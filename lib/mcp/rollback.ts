import { randomUUID } from 'node:crypto';
import { createAdminClient } from '@/lib/supabase/server';
import { decrypt } from '@/lib/crypto';
import { getCustomer } from '@/lib/google-ads/client';
import { executeRollback } from '@/lib/ai/optimizer-agent';
import { rollbackResourcesScoped } from '@/lib/ai/rollback-scope';
import { sendOpsAlert } from '@/lib/notifications/email';
import { McpUserError } from './context';

const ROLLBACK_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * Same rollback as POST /api/actions/rollback, for the Claude connector.
 * The route proves ownership through RLS on the user's session; here the
 * service role reads and ownership is checked explicitly: the action's
 * account must belong to a business owned by this user. Never charged and
 * never behind a subscription, like the route.
 */
export async function undoAction(userId: string, actionId: string) {
  if (!/^[0-9a-f-]{36}$/i.test(actionId)) throw new McpUserError('invalid_id', 'رقم الإجراء غير صحيح.');
  const admin = createAdminClient();

  const { data: action } = await admin
    .from('ai_actions')
    .select('id, account_id, action_type, rollback_payload, rollback_status, reverted_at, created_at')
    .eq('id', actionId)
    .maybeSingle();
  if (!action) throw new McpUserError('action_not_found', 'الإجراء مو موجود.');

  const { data: account } = await admin
    .from('google_ads_accounts')
    .select('id, customer_id, manager_id, refresh_token_encrypted, business_id, businesses!inner(user_id)')
    .eq('id', action.account_id)
    .eq('status', 'active')
    .eq('businesses.user_id', userId)
    .maybeSingle();
  if (!account) throw new McpUserError('action_not_found', 'الإجراء مو موجود.');

  const rollback = action.rollback_payload as Record<string, any> | null;
  if (
    !rollback?.reversible ||
    action.reverted_at ||
    action.rollback_status === 'executing' ||
    Date.now() - new Date(action.created_at).getTime() > ROLLBACK_WINDOW_MS ||
    !rollbackResourcesScoped(rollback, account.customer_id)
  ) {
    throw new McpUserError('rollback_unavailable', 'هذا الإجراء ما يقبل التراجع (انعكس قبل، أو مر عليه أكثر من 30 يوم، أو نوعه ما يتراجع).');
  }

  const rollbackKey = randomUUID();
  const { data: claimed } = await admin
    .from('ai_actions')
    .update({ rollback_status: 'executing', rollback_key: rollbackKey, rollback_started_at: new Date().toISOString() })
    .eq('id', action.id)
    .is('reverted_at', null)
    .or('rollback_status.is.null,rollback_status.neq.executing')
    .select('id')
    .maybeSingle();
  if (!claimed) throw new McpUserError('rollback_unavailable', 'التراجع جاري أو تم قبل.');

  let mutationApplied = false;
  try {
    const customer = getCustomer(account.customer_id, decrypt(account.refresh_token_encrypted), account.manager_id ?? undefined);
    await executeRollback(rollback, customer, { validateOnly: true });
    const result = await executeRollback(rollback, customer);
    mutationApplied = true;
    const { data: recorded, error: recordError } = await admin
      .from('ai_actions')
      .update({
        rollback_status: 'reverted',
        rollback_result: { status: 'reverted', validate_only: 'passed', google_ads_result: result, via: 'claude_connector' },
        reverted_at: new Date().toISOString(),
        reverted_by: userId,
      })
      .eq('id', action.id)
      .eq('rollback_key', rollbackKey)
      .eq('rollback_status', 'executing')
      .select('id')
      .maybeSingle();
    if (recordError || !recorded) throw new Error(`rollback record failed: ${recordError?.message ?? 'no row'}`);
    return { reverted: true, action_id: action.id, message_ar: 'رجعنا التعديل في حساب قوقل أدس.' };
  } catch (error) {
    if (mutationApplied) {
      try {
        await sendOpsAlert({
          subject: 'تراجع Google Ads يحتاج مطابقة يدوية',
          message: 'نجح التراجع من موصل كلود لكن تعذر حفظ السجل. الإجراء مقفل لمنع التكرار.',
          details: { action_id: action.id, account_id: account.id, rollback_key: rollbackKey, action_type: action.action_type },
        });
      } catch {
        // alert is best effort
      }
      return { reverted: true, action_id: action.id, message_ar: 'رجع التعديل في قوقل، وسجل مُضاعِف ينراجع يدوياً.' };
    }
    await admin
      .from('ai_actions')
      .update({
        rollback_status: 'failed',
        rollback_result: { status: 'failed', message: error instanceof Error ? error.message.slice(0, 500) : 'failed', via: 'claude_connector' },
      })
      .eq('id', action.id)
      .eq('rollback_key', rollbackKey);
    throw new McpUserError('rollback_failed', 'قوقل رفضت التراجع. ما تغير شي.');
  }
}
