import assert from 'node:assert/strict';
import test from 'node:test';
import { buildServerEventPayload } from '../lib/analytics/tiktok-events-api';
import { buildTikTokEventId } from '../lib/analytics/tiktok';
import { reportTrialStartToTikTok } from '../lib/analytics/tiktok-trial-event';
import { buildStepsEmail, CONNECTOR_URL } from '../lib/claude-leads/steps-email';

const USER = '0b3a1d2e-1111-4222-8333-444455556666';
const LEAD = '9f8e7d6c-1111-4222-8333-444455556666';
const ENV = { TIKTOK_PIXEL_ID: 'CABCDEFGHIJ123', TIKTOK_EVENTS_API_TOKEN: 'secret-token' };

function adminWithLeads(rows: unknown[], email = 'Owner@Example.com') {
  const seen: string[] = [];
  return {
    seen,
    from: (table: string) => {
      seen.push(table);
      if (table === 'users') {
        return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { registration_source: null }, error: null }) }) }) };
      }
      assert.equal(table, 'claude_connector_leads');
      return {
        select: () => ({
          eq: (_c: string, value: string) => {
            assert.equal(value, 'owner@example.com');
            return { order: () => ({ limit: async () => ({ data: rows, error: null }) }) };
          },
        }),
      };
    },
    auth: { admin: { getUserById: async () => ({ data: { user: { email, user_metadata: {} } }, error: null }) } },
  };
}

test('SubmitForm event id is lead_<id> and shared by pixel and server', () => {
  assert.equal(buildTikTokEventId('SubmitForm', LEAD), `lead_${LEAD}`);
  const p = buildServerEventPayload('SubmitForm', 'CABCDEFGHIJ123', { userId: LEAD, ttclid: 'E_C_P_x' })!;
  assert.equal(p.data[0].event, 'SubmitForm');
  assert.equal(p.data[0].event_id, `lead_${LEAD}`);
});

test('trial event falls back to the /claude lead with the same email', async () => {
  let ctx: any;
  const admin = adminWithLeads([
    { ttclid: null, ttp: null },
    { ttclid: 'E_C_P_lead', ttp: 'ttp-lead', ip: '5.6.7.8', user_agent: 'PhoneUA' },
  ]);
  const out = await reportTrialStartToTikTok({
    admin,
    userId: USER,
    env: ENV,
    send: (async (c: any) => {
      ctx = c;
      return { status: 'sent', testMode: false };
    }) as any,
  });
  assert.equal(out.status, 'sent');
  assert.deepEqual(ctx, { userId: USER, ttclid: 'E_C_P_lead', ttp: 'ttp-lead', ip: '5.6.7.8', userAgent: 'PhoneUA' });
});

test('trial event still skips when no lead carries match keys', async () => {
  const out = await reportTrialStartToTikTok({
    admin: adminWithLeads([{ ttclid: null, ttp: null }]),
    userId: USER,
    env: ENV,
    send: (async () => assert.fail('must not send')) as any,
  });
  assert.deepEqual(out, { status: 'skipped', reason: 'no_match_keys' });
});

test('steps email carries the connector link and no dashes', () => {
  const e = buildStepsEmail();
  assert.ok(e.html.includes(CONNECTOR_URL));
  assert.ok(e.text.includes(CONNECTOR_URL));
  assert.ok(!/[—–]/.test(e.html + e.text + e.subject));
});
