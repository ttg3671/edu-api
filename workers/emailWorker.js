import { Worker } from 'bullmq';
import redisClient from '../config/redis.js';
import logger from '../libs/logger.js';
import { sendEmail } from '../services/service.js';

const emailWorker = new Worker('email-tasks', async (job) => {
  const { to, subject, html, text, from } = job.data;

  logger.info(`Processing email job [Job ID: ${job.id}] to: ${to} (Subject: "${subject}")`);

  if (!to) {
    throw new Error('Email recipient (to) is missing in job data');
  }

  const result = await sendEmail({ to, subject, html, text, from });

  if (!result.isSuccess) {
    throw new Error(result.error || 'Failed to send email via SMTP');
  }

  return result;
}, {
  connection: redisClient,
  concurrency: 5,
  removeOnComplete: { count: 100 },
  removeOnFail: { count: 500 }
});

emailWorker.on('completed', (job) => {
  logger.info(`Email job ${job.id} completed successfully for recipient ${job.data?.to}`);
});

emailWorker.on('failed', (job, err) => {
  logger.error(`Email job ${job.id} failed for recipient ${job.data?.to}: ${err.message}`);
});

export default emailWorker;
