/**
 * services/automationEngine.js
 *
 * Automation phases:
 *   - finder: TomTom lead search only (can run multiple times per day)
 *   - send:   email queue from existing verified leads
 *   - all:    finder then send in one run (legacy)
 */

const Automation = require('../models/Automation');
const Campaign = require('../models/Campaign');
const Batch = require('../models/Batch');
const Lead = require('../models/Lead');
const Project = require('../models/Project');
const Template = require('../models/Template');
const emailSender = require('./emailSender');
const leadFinderService = require('./leadFinderService');
const { assertTemplateVariables } = require('./templateVariables');

const DEFAULT_FINDER_TIMES = ['09:00', '13:00', '17:00'];
const FINDER_MIN_GAP_MS = 2 * 60 * 60 * 1000;

function getFinderScheduleTimes(automation) {
  const raw = automation.finderScheduleTimes;
  if (Array.isArray(raw) && raw.length > 0) {
    return raw.filter((t) => typeof t === 'string' && /^\d{2}:\d{2}$/.test(t));
  }
  return DEFAULT_FINDER_TIMES;
}

async function countReadyToSendLeads(automation) {
  const batchIds = await Batch.find({ projectId: automation.projectId }, '_id');
  const ids = batchIds.map((b) => b._id);
  if (ids.length === 0) return 0;

  return Lead.countDocuments({
    batchId: { $in: ids },
    status: 'Valid',
    emailVerified: true,
    email: { $exists: true, $ne: '' },
    emailedTemplateIds: { $nin: [automation.templateId] },
  });
}

async function describeEmptySendQueue(automation, batchIds) {
  const templateId = automation.templateId;
  const base = { batchId: { $in: batchIds } };

  const [total, validVerified, ready, alreadyEmailed] = await Promise.all([
    Lead.countDocuments(base),
    Lead.countDocuments({
      ...base,
      status: 'Valid',
      emailVerified: true,
      email: { $exists: true, $ne: '' },
    }),
    countReadyToSendLeads(automation),
    Lead.countDocuments({ ...base, emailedTemplateIds: templateId }),
  ]);

  if (total === 0) {
    return 'No leads in project batches — run Find or import leads first.';
  }
  if (ready === 0 && alreadyEmailed > 0 && validVerified <= alreadyEmailed) {
    return `${alreadyEmailed} lead(s) already got this template — queue empty.`;
  }
  if (ready === 0 && validVerified === 0) {
    return `${total} lead(s) in batches but none verified yet — wait for verification.`;
  }
  if (ready > 0) {
    return `Queue has ${ready} ready lead(s) but none selected (daily limit ${automation.dailyLimit}).`;
  }
  return 'No verified leads waiting for this template.';
}

async function claimAutomation(automationId) {
  const now = new Date();
  const thirtyMinutesAgo = new Date(now.getTime() - 30 * 60 * 1000);

  return Automation.findOneAndUpdate(
    {
      _id: automationId,
      status: 'active',
      $or: [
        { isRunning: false },
        { isRunning: { $exists: false } },
        { runStartedAt: { $lt: thirtyMinutesAgo } },
        { runStartedAt: null },
      ],
    },
    {
      $set: {
        isRunning: true,
        runStartedAt: now,
        lastRunAt: now,
      },
    },
    { new: true }
  );
}

async function runFinderStep(automation) {
  if (automation.status !== 'active') {
    return { foundCount: 0, skipped: true };
  }
  if (automation.leadSource !== 'finder' || !automation.finder) {
    return { foundCount: 0, skipped: true };
  }

  if (leadFinderService.isLeadFinderActive()) {
    automation.lastRunFinderStatus = 'skipped';
    automation.lastRunFinderMessage = 'Another lead finder run was in progress';
    automation.lastRunFoundCount = 0;
    automation.lastFinderRunAt = new Date();
    await automation.save();
    return { foundCount: 0, skipped: true };
  }

  try {
    const finderLeadsPerDay = Math.max(
      5,
      Math.min(100, Number(automation.finder.leadsPerDay) || 50)
    );
    const finderResult = await leadFinderService.runMultiNicheSearch({
      projectId: automation.projectId.toString(),
      country: automation.finder.country,
      city: automation.finder.allCities ? '' : automation.finder.city || '',
      niches: automation.finder.niches,
      totalLeads: finderLeadsPerDay,
      batchNamePrefix: 'Auto',
      cursor: automation.finderCursor,
    });

    if (finderResult.allNichesExhausted) {
      automation.finderCursor = null;
      automation.lastRunFinderStatus = 'ok';
      automation.lastRunFinderMessage = 'No more new leads available for these settings';
      automation.lastRunFoundCount = finderResult.totalFound || 0;
    } else if (finderResult.stopReason === 'rate_limit') {
      automation.finderCursor = finderResult.endCursor;
      automation.lastRunFinderStatus = 'failed';
      automation.lastRunFinderMessage = 'TomTom credits or rate limit reached';
      automation.lastRunFoundCount = finderResult.totalFound || 0;
    } else if (finderResult.stopReason === 'call_cap') {
      automation.finderCursor = finderResult.endCursor;
      automation.lastRunFinderStatus = 'failed';
      automation.lastRunFinderMessage = 'Reached the search limit for this run';
      automation.lastRunFoundCount = finderResult.totalFound || 0;
    } else {
      automation.finderCursor = finderResult.endCursor;
      automation.lastRunFinderStatus = 'ok';
      automation.lastRunFinderMessage = `Saved ${finderResult.totalFound || 0} of ${finderLeadsPerDay}`;
      automation.lastRunFoundCount = finderResult.totalFound || 0;
    }

    automation.lastFinderRunAt = new Date();
    await automation.save();
    return { foundCount: automation.lastRunFoundCount || 0, skipped: false };
  } catch (err) {
    console.error(`[AutomationEngine] Lead finding failed for "${automation.name}":`, err.message);
    let failMsg = err.message || 'Lead finding failed';
    const httpStatus = err.response?.status;
    if (httpStatus === 403 || httpStatus === 429) {
      failMsg = 'TomTom credits or rate limit reached';
    }
    if (err.code === 'FINDER_BUSY') {
      automation.lastRunFinderStatus = 'skipped';
      automation.lastRunFinderMessage = 'Another lead finder run was in progress';
    } else {
      automation.lastRunFinderStatus = 'failed';
      automation.lastRunFinderMessage = failMsg;
    }
    automation.lastRunFoundCount = 0;
    automation.lastFinderRunAt = new Date();
    await automation.save();
    return { foundCount: 0, skipped: false };
  }
}

async function runSendStep(automation, project, template) {
  const batches = await Batch.find({ projectId: project._id }, '_id');
  const batchIds = batches.map((b) => b._id);

  if (batchIds.length === 0) {
    automation.lastRunSentCount = 0;
    automation.lastSendRunAt = new Date();
    await automation.save();
    return { sentCount: 0, skipped: false };
  }

  const leads = await Lead.find({
    batchId: { $in: batchIds },
    status: 'Valid',
    emailVerified: true,
    email: { $exists: true, $ne: '' },
    emailedTemplateIds: { $nin: [automation.templateId] },
  })
    .sort({ createdAt: 1, _id: 1 })
    .limit(automation.dailyLimit);

  if (leads.length === 0) {
    const detail = await describeEmptySendQueue(automation, batchIds);

    automation.lastRunSentCount = 0;
    automation.lastRunFinderMessage = detail;
    automation.lastSendRunAt = new Date();
    await automation.save();
    return { sentCount: 0, skipped: false };
  }

  try {
    await emailSender.setupTransport(project);
  } catch (configErr) {
    automation.lastRunSentCount = 0;
    automation.lastRunFinderMessage = `Send blocked: ${configErr.message}`;
    automation.lastSendRunAt = new Date();
    await automation.save();
    return { sentCount: 0, skipped: false };
  }

  const runDate = new Date().toLocaleDateString('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
  });
  const campaign = new Campaign({
    name: `Automation: ${automation.name} — ${runDate}`,
    projectId: project._id,
    templateId: template._id,
    batchIds,
    totalRecipients: leads.length,
    status: 'sending',
    emailGapSeconds: automation.emailGapSeconds ?? 30,
    partCount: automation.partCount ?? 1,
    partGapMinutes: automation.partGapMinutes ?? 0,
  });
  await campaign.save();

  let sentCount = 0;
  try {
    const result = await emailSender.sendEmailsToLeads({
      project,
      template,
      leads,
      campaign,
      onLeadSent: async (lead) => {
        await Lead.findByIdAndUpdate(lead._id, {
          $addToSet: { emailedTemplateIds: automation.templateId },
        });
      },
    });
    sentCount = result.sentCount;
    if (result.failedCount > 0) {
      campaign.failedCount = result.failedCount;
    }
  } catch (sendErr) {
    campaign.status = 'failed';
    campaign.lastSendError = String(sendErr.message || 'Send failed').slice(0, 500);
    campaign.sentAt = new Date();
    await campaign.save();
    automation.lastRunSentCount = 0;
    automation.lastRunFinderMessage = `Send failed: ${sendErr.message || 'Unknown error'}`;
    automation.lastSendRunAt = new Date();
    await automation.save();
    return { sentCount: 0, skipped: false };
  }

  const failedCount = campaign.failedCount || 0;
  campaign.status = sentCount > 0 ? 'completed' : 'failed';
  campaign.sentAt = new Date();
  await campaign.save();

  automation.lastRunSentCount = sentCount;
  automation.lastSendRunAt = new Date();
  if (sentCount === 0 && failedCount > 0) {
    const hint = campaign.lastSendError ? ` First error: ${campaign.lastSendError}` : '';
    automation.lastRunFinderMessage =
      `Leads were queued but every send failed (${failedCount}).${hint}`;
  }
  await automation.save();

  return { sentCount, skipped: false };
}

/**
 * @param {string|ObjectId} automationId
 * @param {{ phase?: 'finder'|'send'|'all' }} options
 */
async function runAutomation(automationId, options = {}) {
  const phase = options.phase || 'all';
  const automation = await claimAutomation(automationId);

  if (!automation) {
    console.log(
      `[AutomationEngine] Could not claim automation ${automationId} (already running, paused, or not found).`
    );
    return { sentCount: 0, foundCount: 0, skipped: true, phase };
  }

  try {
    const project = await Project.findById(automation.projectId).populate('emailApiAccountId');
    if (!project) {
      const msg = 'Project was deleted — automation paused automatically';
      await Automation.findByIdAndUpdate(automationId, {
        $set: { status: 'paused', isRunning: false, lastRunFinderMessage: msg, orphanReason: msg },
      });
      return { sentCount: 0, foundCount: 0, skipped: true, phase };
    }

    const template = await Template.findById(automation.templateId);
    if (!template) {
      const msg = 'Template was deleted — automation paused automatically';
      await Automation.findByIdAndUpdate(automationId, {
        $set: { status: 'paused', isRunning: false, lastRunFinderMessage: msg, orphanReason: msg },
      });
      return { sentCount: 0, foundCount: 0, skipped: true, phase };
    }

    if (phase === 'send' || phase === 'all') {
      try {
        assertTemplateVariables(template.subject, template.body);
      } catch (variableErr) {
        if (variableErr.code !== 'UNKNOWN_TEMPLATE_VARIABLES') throw variableErr;
        automation.lastRunSentCount = 0;
        automation.lastRunFinderStatus = 'failed';
        automation.lastRunFinderMessage = variableErr.message;
        await automation.save();
        return { sentCount: 0, foundCount: 0, skipped: true, phase };
      }
    }

    let foundCount = 0;
    let sentCount = 0;

    if (phase === 'finder' || phase === 'all') {
      const finderResult = await runFinderStep(automation);
      foundCount = finderResult.foundCount;
      if (phase === 'finder') {
        return { sentCount: 0, foundCount, skipped: finderResult.skipped, phase };
      }
    }

    if (phase === 'send' || phase === 'all') {
      const sendResult = await runSendStep(automation, project, template);
      sentCount = sendResult.sentCount;
    }

    console.log(
      `[AutomationEngine] "${automation.name}" phase=${phase} — found:${foundCount} sent:${sentCount}`
    );

    return { sentCount, foundCount, skipped: false, phase };
  } finally {
    await Automation.findByIdAndUpdate(automationId, { $set: { isRunning: false } });
  }
}

module.exports = {
  runAutomation,
  countReadyToSendLeads,
  getFinderScheduleTimes,
  DEFAULT_FINDER_TIMES,
  FINDER_MIN_GAP_MS,
};