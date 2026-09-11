import { test, describe, before, after } from 'node:test';
import assert from 'node:assert/strict';
import {
  isValidEmailFormat,
  validateEmailAddress,
  isPermanentFailure,
  maskEmail,
  getEmailDedupKey,
  acquireEmailDedupLock,
  releaseEmailDedupLock,
  checkGlobalEmailRateLimit,
  incrementGlobalEmailCount,
  recordEmailQueued,
  recordEmailDelivered,
  recordEmailFailed,
  recordEmailDeduplicated,
  getDeliveryStats,
  KNOWN_PRIVACY_RELAYS
} from '../services/emailSecurity.service.js';
import {
  normalizeIp,
  hashEmail,
  recordStrike,
  isIpBlocked,
  isSuspiciousActivity,
  trackEmailTargeting,
  verifyCaptchaToken,
  clearSuspicion
} from '../services/abuseDetection.service.js';
import { createEmailRateLimiter } from '../middleware/emailRateLimiter.middleware.js';
import redisClient from '../config/redis.js';

describe('Email Security & Validation Suite', () => {
  before(async () => {
    if (redisClient.status !== 'ready') {
      await new Promise((resolve) => redisClient.once('ready', resolve));
    }
  });

  test('RFC 5322 Email Syntax Validation', () => {
    assert.equal(isValidEmailFormat('user@example.com'), true);
    assert.equal(isValidEmailFormat('firstname.lastname@domain.co.uk'), true);
    assert.equal(isValidEmailFormat('user+tag@domain.com'), true);
    assert.equal(isValidEmailFormat('invalid-email'), false);
    assert.equal(isValidEmailFormat('@missingusername.com'), false);
    assert.equal(isValidEmailFormat('missingdomain@'), false);
    assert.equal(isValidEmailFormat(''), false);
    assert.equal(isValidEmailFormat(null), false);
  });

  test('Legitimate Privacy Relay and Temporary Email Domains Allowed', async () => {
    // Known privacy relays must be allowed and recognized
    assert.equal(KNOWN_PRIVACY_RELAYS.has('privaterelay.appleid.com'), true);
    assert.equal(KNOWN_PRIVACY_RELAYS.has('duck.com'), true);
    assert.equal(KNOWN_PRIVACY_RELAYS.has('mozmail.com'), true);
    assert.equal(KNOWN_PRIVACY_RELAYS.has('simplelogin.com'), true);
    assert.equal(KNOWN_PRIVACY_RELAYS.has('passmail.net'), true);

    const appleRelayResult = await validateEmailAddress('member123@privaterelay.appleid.com');
    assert.equal(appleRelayResult.isValid, true);
    assert.equal(appleRelayResult.isTemporaryOrRelay, true);

    const duckRelayResult = await validateEmailAddress('secureuser@duck.com');
    assert.equal(duckRelayResult.isValid, true);
    assert.equal(duckRelayResult.isTemporaryOrRelay, true);

    const testDomainResult = await validateEmailAddress('test@example.com');
    assert.equal(testDomainResult.isValid, true);
  });

  test('Permanent vs Transient SMTP Failure Classification', () => {
    // Permanent SMTP failures (MUST NOT be retried)
    assert.equal(isPermanentFailure({ responseCode: 550, message: '5.1.1 User unknown' }), true);
    assert.equal(isPermanentFailure('550 Mailbox unavailable'), true);
    assert.equal(isPermanentFailure('553 Invalid mailbox address'), true);
    assert.equal(isPermanentFailure('554 Transaction failed: recipient address rejected'), true);
    assert.equal(isPermanentFailure('5.1.1 Address rejected: no such user'), true);
    assert.equal(isPermanentFailure('501 Syntax error in parameters'), true);
    assert.equal(isPermanentFailure('The email domain does not accept emails: no MX records found'), true);
    assert.equal(isPermanentFailure('Recipient address rejected: access denied'), true);
    assert.equal(isPermanentFailure('Domain not found'), true);

    // Transient SMTP failures (SHOULD be retried with backoff)
    assert.equal(isPermanentFailure({ responseCode: 421, message: 'Service not available, closing transmission channel' }), false);
    assert.equal(isPermanentFailure('450 Requested mail action not taken: mailbox busy'), false);
    assert.equal(isPermanentFailure('ETIMEDOUT: Connection timed out'), false);
    assert.equal(isPermanentFailure('ECONNREFUSED 127.0.0.1:587'), false);
    assert.equal(isPermanentFailure('Network socket timeout'), false);
  });

  test('Email Privacy Masking', () => {
    assert.equal(maskEmail('eduardo.garcia@edumovimiento.com'), 'e***a@edumovimiento.com');
    assert.equal(maskEmail('ab@domain.com'), 'a***@domain.com');
    assert.equal(maskEmail('info@domain.com'), 'i***o@domain.com');
    assert.equal(maskEmail(''), 'unknown');
  });

  test('Deterministic Deduplication Key & Redis Lock', async () => {
    const email = 'dedup.test@example.com';
    const action = 'otp';

    const key1 = getEmailDedupKey(email, action, 300);
    const key2 = getEmailDedupKey(email, action, 300);
    assert.equal(key1, key2, 'Keys generated in the same window must match');

    // Test atomic lock acquisition
    const lock1 = await acquireEmailDedupLock(email, action, 5);
    assert.equal(lock1, true, 'First lock attempt must succeed');

    const lock2 = await acquireEmailDedupLock(email, action, 5);
    assert.equal(lock2, false, 'Concurrent duplicate lock attempt must fail');

    await releaseEmailDedupLock(email, action, 5);
    const lock3 = await acquireEmailDedupLock(email, action, 5);
    assert.equal(lock3, true, 'Lock must succeed after release');
    await releaseEmailDedupLock(email, action, 5);
  });

  test('Global Email Rate Limiter Tracking', async () => {
    const initialCheck = await checkGlobalEmailRateLimit();
    assert.equal(typeof initialCheck.allowed, 'boolean');
    assert.equal(typeof initialCheck.currentMinute, 'number');

    await incrementGlobalEmailCount();

    const postCheck = await checkGlobalEmailRateLimit();
    assert.equal(typeof postCheck.currentMinute, 'number');
  });

  test('Safe Delivery Monitoring & Metrics', async () => {
    const testRecipient = 'monitor.test@example.com';
    const testSubject = 'Monitoring Test Notification';

    await recordEmailQueued({ jobId: 'test_job_1', to: testRecipient, action: 'otp', subject: testSubject });
    await recordEmailDelivered({ messageId: 'msg_1', to: testRecipient, action: 'otp', subject: testSubject, durationMs: 120 });
    await recordEmailFailed({ error: '550 User unknown', to: testRecipient, action: 'otp', subject: testSubject, isPermanent: true });
    await recordEmailDeduplicated({ to: testRecipient, action: 'otp', subject: testSubject });

    const stats = await getDeliveryStats();
    assert.ok(stats.totals.sent >= 1);
    assert.ok(stats.totals.queued >= 1);
    assert.ok(stats.totals.failedPermanent >= 1);
    assert.ok(stats.totals.deduplicated >= 1);
    assert.ok(['HEALTHY', 'WARNING_HIGH_BOUNCE_RATE', 'CRITICAL_HIGH_BOUNCE_RATE'].includes(stats.healthStatus));
    assert.ok(Array.isArray(stats.recentLogs));
    assert.ok(stats.recentLogs.length > 0);
  });
});

describe('Abuse Detection & Anti-Abuse Suite', () => {
  const testIp = '198.51.100.42';
  const testEmail = 'abuse.target@example.com';

  after(async () => {
    // Cleanup Redis test keys
    await redisClient.del(`abuse:strikes:ip:${testIp}`);
    await redisClient.del(`abuse:blocked:ip:${testIp}`);
    await redisClient.del(`abuse:ip_targets:${testIp}`);
  });

  test('IP Normalization', () => {
    assert.equal(normalizeIp('::ffff:192.168.1.1'), '192.168.1.1');
    assert.equal(normalizeIp(' 10.0.0.1 '), '10.0.0.1');
    assert.equal(normalizeIp(''), '127.0.0.1');
  });

  test('Abuse Strikes & Automatic IP Blocking', async () => {
    await redisClient.del(`abuse:strikes:ip:${testIp}`);
    await redisClient.del(`abuse:blocked:ip:${testIp}`);

    const res1 = await recordStrike(testIp, testEmail, 'test_violation');
    assert.equal(res1.isBlocked, false);
    assert.equal(res1.strikes, 1);

    // Record strikes up to threshold (5 strikes = blocked)
    await recordStrike(testIp, testEmail, 'test_violation');
    await recordStrike(testIp, testEmail, 'test_violation');
    await recordStrike(testIp, testEmail, 'test_violation');
    const resBlocked = await recordStrike(testIp, testEmail, 'test_violation');

    assert.equal(resBlocked.isBlocked, true);
    assert.ok(resBlocked.remainingSeconds > 0);

    const check = await isIpBlocked(testIp);
    assert.equal(check.blocked, true);
    assert.ok(check.remainingSeconds > 0);
  });

  test('CAPTCHA Verification Flow', async () => {
    // Test token bypass
    const testTokenResult = await verifyCaptchaToken('TEST_CAPTCHA_PASS', testIp);
    assert.equal(testTokenResult.isValid, true);

    // Missing token
    const emptyResult = await verifyCaptchaToken('', testIp);
    assert.equal(emptyResult.isValid, false);
  });
});

describe('Email Rate Limiter Middleware Suite', () => {
  const limiterIp = '203.0.113.88';
  const limiterEmail = 'rate.test@example.com';

  after(async () => {
    await redisClient.del(`abuse:blocked:ip:${limiterIp}`);
    await redisClient.del(`cooldown:email:test_action:${hashEmail(limiterEmail)}`);
    await redisClient.del(`ratelimit:email:test_action:${hashEmail(limiterEmail)}`);
    await redisClient.del(`ratelimit:ip:test_action:${limiterIp}`);
  });

  test('Enforces Cooldown (HTTP 429 & Retry-After Header)', async () => {
    const middleware = createEmailRateLimiter({
      action: 'test_action',
      cooldownSeconds: 60,
      emailLimit: 5,
      ipLimit: 10,
      checkCaptcha: false,
      validateEmailDomain: false
    });

    const req1 = {
      ip: limiterIp,
      headers: {},
      body: { email: limiterEmail }
    };

    let nextCalled = false;
    const res1 = {
      status: (code) => {
        return { json: () => {} };
      },
      setHeader: () => {}
    };

    await middleware(req1, res1, () => {
      nextCalled = true;
    });

    assert.equal(nextCalled, true, 'First request within limits should proceed to next()');

    // Second immediate request must hit the 60s cooldown
    let statusCode = null;
    let responseBody = null;
    let retryAfterHeader = null;

    const req2 = {
      ip: limiterIp,
      headers: {},
      body: { email: limiterEmail }
    };

    const res2 = {
      status: (code) => {
        statusCode = code;
        return {
          json: (data) => {
            responseBody = data;
          }
        };
      },
      setHeader: (header, val) => {
        if (header.toLowerCase() === 'retry-after') {
          retryAfterHeader = val;
        }
      }
    };

    let next2Called = false;
    await middleware(req2, res2, () => {
      next2Called = true;
    });

    assert.equal(next2Called, false, 'Second request must be blocked by cooldown');
    assert.equal(statusCode, 429, 'Cooldown must return HTTP 429 Too Many Requests');
    assert.ok(responseBody.cooldownRemaining > 0, 'Response must include cooldownRemaining');
    assert.ok(retryAfterHeader > 0, 'Response must set Retry-After header');
  });

  after(() => {
    try {
      redisClient.disconnect();
    } catch {
      // Ignore
    }
  });
});
