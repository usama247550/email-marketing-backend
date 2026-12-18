/**
 * services/scheduler.js
 *
 * Automations with splitFindSend (default):
 *   - Lead finder at finderScheduleTimes (e.g. 09:00, 13:00, 17:00), min 2h apart
 *   - Send emails at scheduledTime once per day
 *
 * Legacy (splitFindSend false): single combined run at scheduledTime
 */

const cron = require('node-cron');
const { formatInTimeZone, toZonedTime } = require('date-fns-tz');
const Automation = require('../models/Automation');
const {
  runAutomation,
  getFinderScheduleTimes,
  FINDER_MIN_GAP_MS,
} = require('./automationEngine');
const { pollBrevoOpens } = require('./brevoEventsPoller');

const runningAutomations = new Set();
let isPollerRunning = false;

function startOfTodayUTC(nowUTC, TZ) {
  const zonedNow = toZonedTime(nowUTC, TZ);
  const startOfTodayTZ = new Date(zonedNow);
  startOfTodayTZ.setHours(0, 0, 0, 0);
  return new Date(startOfTodayTZ.getTime() - zonedNow.getTimezoneOffset() * 60 * 1000);
}

function fireAutomation(automation, phase) {
  const id = automation._id.toString();
  if (runningAutomations.has(id)) {
    console.warn(`[Scheduler] "${automation.name}" already running — skipping overlap.`);
    return;
  }
  runningAutomations.add(id);
  runAutomation(id, { phase })
    .catch((err) => {
      console.error(`[Scheduler] Error in "${automation.name}" (${phase}):`, err.message);
    })
    .finally(() => {
      runningAutomations.delete(id);
    });
}

const startScheduler = () => {
  if (process.env.ENABLE_SCHEDULER === 'false') {
    console.log('[Scheduler] ENABLE_SCHEDULER is "false" — automation scheduler OFF.');
    return;
  }

  const TZ = process.env.SCHEDULER_TIMEZONE || 'Asia/Karachi';
  const startupNow = new Date();
  console.log('[Scheduler] Automation scheduler ON.');
  console.log(`[Scheduler] Timezone: ${TZ} | now: ${formatInTimeZone(startupNow, TZ, 'yyyy-MM-dd HH:mm:ss')}`);

  cron.schedule('* * * * *', async () => {
    const nowUTC = new Date();
    const nowTime = formatInTimeZone(nowUTC, TZ, 'HH:mm');
    const startToday = startOfTodayUTC(nowUTC, TZ);

    let activeAutomations;
    try {
      activeAutomations = await Automation.find({ status: 'active' });
    } catch (err) {
      console.error('[Scheduler] DB error:', err.message);
      return;
    }

    if (activeAutomations.length === 0) return;

    for (const automation of activeAutomations) {
      if (automation.status !== 'active') continue;

      const split = automation.splitFindSend !== false;

      if (split && automation.leadSource === 'finder') {
        const times = getFinderScheduleTimes(automation);
        if (times.includes(nowTime)) {
          const last = automation.lastFinderRunAt
            ? new Date(automation.lastFinderRunAt).getTime()
            : 0;
          if (nowUTC.getTime() - last >= FINDER_MIN_GAP_MS) {
            console.log(`[Scheduler] → Finder "${automation.name}" @ ${nowTime}`);
            fireAutomation(automation, 'finder');
          }
        }
      }

      if (automation.scheduledTime !== nowTime) continue;

      if (split) {
        const lastSend = automation.lastSendRunAt
          ? new Date(automation.lastSendRunAt)
          : null;
        if (lastSend && lastSend >= startToday) continue;
        console.log(`[Scheduler] → Send "${automation.name}" @ ${nowTime}`);
        fireAutomation(automation, 'send');
      } else {
        const last = automation.lastRunAt ? new Date(automation.lastRunAt) : null;
        if (last && last >= startToday) continue;
        console.log(`[Scheduler] → Combined "${automation.name}" @ ${nowTime}`);
        fireAutomation(automation, 'all');
      }
    }

    const minute = nowUTC.getMinutes();
    if (minute % 5 === 0) {
      if (isPollerRunning) return;
      isPollerRunning = true;
      const isHourlyWidePass = minute % 60 === 0;
      pollBrevoOpens({ isWidePass: isHourlyWidePass })
        .catch((err) => console.error('[Scheduler] Brevo poller error:', err.message))
        .finally(() => {
          isPollerRunning = false;
        });
    }
  });
};

module.exports = { startScheduler };