import { Queue } from 'bullmq';
import redisClient from '../config/redis.js';

// This queue will hold your Stripe webhook tasks
export const webhookQueue = new Queue('stripe-webhooks', {
  connection: redisClient,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 5000,
    },
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 5000 }
  }
});

// This queue will hold your background email tasks
export const emailQueue = new Queue('email-tasks', {
  connection: redisClient,
  defaultJobOptions: {
    attempts: 5,
    backoff: {
      type: 'exponential',
      delay: 5000,
    },
    removeOnComplete: { count: 1000 },
    removeOnFail: { count: 5000 }
  }
});

/**
 * Helper to enqueue an email task
 * @param {Object} emailData - { to, subject, html, text, from }
 * @param {Object} [options] - Optional BullMQ job options
 * @returns {Promise<Job>}
 */
export const enqueueEmail = async (emailData, options = {}) => {
  return await emailQueue.add('send-email', emailData, options);
};
