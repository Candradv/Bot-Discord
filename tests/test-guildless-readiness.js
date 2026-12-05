const db = require('../src/database/db');
const appealInteractions = require('../src/utils/appealInteractions');
const { config } = require('../src/config');

async function run() {
  const previousConfig = {
    ownerRoleId: config.ownerRoleId,
    staffRoleId: config.staffRoleId,
    guildStaffRoleId: config.guildStaffRoleId,
    guildStaffUserIds: config.guildStaffUserIds,
    guildAppealChannelId: config.guildAppealChannelId,
    appealLogChannelId: config.appealLogChannelId,
  };
  const applicantIds = [
    `1${Date.now()}001`,
    `1${Date.now()}002`,
    `1${Date.now()}003`,
    `1${Date.now()}004`,
  ];
  const sentStaffDms = [];
  const sentApplicantDms = new Set();
  let submittedAppealEmbed;
  let sentMessageId = 0;

  config.ownerRoleId = 'test-owner-role';
  config.staffRoleId = 'test-notification-role';
  config.guildStaffRoleId = '';
  config.guildStaffUserIds = [];
  config.guildAppealChannelId = 'test-staff-channel';
  config.appealLogChannelId = '';

  const staffUsers = new Map([
    ['test-owner-user', async (payload) => sentStaffDms.push(`owner:${payload.embeds[0].data.title}`)],
    ['test-officer-user', async (payload) => sentStaffDms.push(`officer:${payload.embeds[0].data.title}`)],
    ['test-role-owner-user', async (payload) => sentStaffDms.push(`role-owner:${payload.embeds[0].data.title}`)],
  ]);
  const roleMembers = new Map([
    ['test-officer-user', {
      id: 'test-officer-user',
      roles: { cache: new Map([['test-notification-role', {}]]) },
    }],
    ['test-role-owner-user', {
      id: 'test-role-owner-user',
      roles: { cache: new Map([['test-notification-role', {}]]) },
    }],
  ]);
  const guild = {
    id: 'test-guild-id',
    name: 'Test Guild',
    ownerId: 'test-owner-user',
    members: { fetch: async () => roleMembers },
  };
  const staffChannel = {
    id: config.guildAppealChannelId,
    isTextBased: () => true,
    send: async (payload) => {
      submittedAppealEmbed = payload.embeds[0];
      sentMessageId += 1;
      return { id: `test-staff-message-${sentMessageId}` };
    },
  };
  const client = {
    channels: { fetch: async () => staffChannel },
    users: {
      fetch: async (userId) => ({
        id: userId,
        send: staffUsers.get(userId) || (async () => sentApplicantDms.add(userId)),
      }),
    },
  };

  function makeInteraction(userId, ready, penalty = false) {
    const textInputs = {
      appeal_input_roblox_username: 'ReadyPlayer',
      appeal_input_gear_score: '16500',
      appeal_input_alasan: 'I would like to join the guild.',
      appeal_input_roblox_experience: 'Level 85, active daily, plays every day.',
    };

    return {
      customId: 'appeal_modal_form',
      user: { id: userId, username: 'ReadyPlayer', tag: 'ReadyPlayer#0001' },
      guild,
      client,
      fields: {
        getTextInputValue: (field) => textInputs[field],
        getCheckboxGroup: () => [
          ...(ready ? ['ready'] : []),
          ...(penalty ? ['penalty'] : []),
        ],
      },
      deferReply: async () => {},
      editReply: async () => {},
    };
  }

  async function openPenaltyHoursForm(userId) {
    let prompt;
    const initialInteraction = makeInteraction(userId, false, true);
    initialInteraction.editReply = async (payload) => {
      prompt = payload;
    };
    await appealInteractions.handleAppealModal(initialInteraction);

    const button = prompt?.components?.[0]?.components?.[0];
    if (!button) throw new Error('Penalty selection did not prompt for remaining hours');

    let modal;
    await appealInteractions.handleAppealButton({
      customId: button.data.custom_id,
      user: { id: userId },
      showModal: async (builder) => {
        modal = builder.toJSON();
      },
    });

    return {
      modal,
      interaction: makeInteraction(userId, false, true),
    };
  }

  try {
    const modal = appealInteractions.createSimplifiedAppealModal().toJSON();
    const readinessLabel = modal.components.find((component) =>
      component.component.custom_id === 'appeal_input_guildless_ready');
    const statusOptions = readinessLabel?.component.options.map((option) => option.value) || [];
    if (
      modal.components.length !== 5 ||
      !readinessLabel ||
      readinessLabel.component.required !== false ||
      !statusOptions.includes('ready') ||
      !statusOptions.includes('penalty') ||
      !modal.components.some((component) =>
        component.component.custom_id === 'appeal_input_roblox_experience')
    ) {
      throw new Error('Guildless readiness checkbox is missing or the modal is invalid');
    }
    if (modal.components.some((component) => component.component.type === 4 && component.component.label)) {
      throw new Error('Text inputs inside Label components must not have their own label');
    }

    await appealInteractions.handleAppealModal(makeInteraction(applicantIds[0], true));
    const readyAppeal = db.db.prepare('SELECT * FROM appeals WHERE user_id = ?').get(applicantIds[0]);
    const guildStatus = submittedAppealEmbed.data.fields.find((field) => field.name === '🚪 Guild Status');

    if (readyAppeal?.guildless_ready !== 1 || !guildStatus?.value.includes('ready to join')) {
      throw new Error('Checked readiness was not stored and shown to staff');
    }
    if (sentStaffDms.length !== 3 || !sentStaffDms.every((dm) => dm.includes('Applicant Ready to Join'))) {
      throw new Error('The server Owner and all members of the configured Officer role were not DM notified');
    }
    if (!sentApplicantDms.has(applicantIds[0])) {
      throw new Error('Applicant confirmation DM was not sent');
    }

    await appealInteractions.handleAppealModal(makeInteraction(applicantIds[1], false));
    const notReadyAppeal = db.db.prepare('SELECT * FROM appeals WHERE user_id = ?').get(applicantIds[1]);
    if (notReadyAppeal?.guildless_ready !== 0 || sentStaffDms.length !== 3) {
      throw new Error('Unchecked readiness should not notify Owner/Officer');
    }

    const penaltyHoursFlow = await openPenaltyHoursForm(applicantIds[2]);
    if (
      penaltyHoursFlow.modal?.components?.[0]?.component?.custom_id !== 'appeal_input_guild_penalty_hours' ||
      db.db.prepare('SELECT * FROM appeals WHERE user_id = ?').get(applicantIds[2])
    ) {
      throw new Error('Penalty hours form did not open as a separate step');
    }
    penaltyHoursFlow.interaction.customId = penaltyHoursFlow.modal.custom_id;
    penaltyHoursFlow.interaction.fields = {
      getTextInputValue: (field) => field === 'appeal_input_guild_penalty_hours' ? '12' : '',
    };
    await appealInteractions.handleAppealModal(penaltyHoursFlow.interaction);
    const penaltyAppeal = db.db.prepare('SELECT * FROM appeals WHERE user_id = ?').get(applicantIds[2]);
    const penaltyStatus = submittedAppealEmbed.data.fields.find((field) => field.name === '🚪 Guild Status');
    if (
      penaltyAppeal?.guild_penalty !== 1 ||
      penaltyAppeal?.guild_penalty_hours !== 12 ||
      penaltyAppeal?.roblox_experience !== 'Level 85, active daily, plays every day.' ||
      !penaltyStatus?.value.includes('12 hours remaining')
    ) {
      throw new Error('Selected guild penalty and remaining hours were not stored and shown to staff');
    }

    let invalidPenaltyReply = '';
    const invalidPenaltyFlow = await openPenaltyHoursForm(applicantIds[3]);
    invalidPenaltyFlow.interaction.customId = invalidPenaltyFlow.modal.custom_id;
    invalidPenaltyFlow.interaction.fields = {
      getTextInputValue: (field) => field === 'appeal_input_guild_penalty_hours' ? 'unknown' : '',
    };
    const invalidPenaltyInteraction = invalidPenaltyFlow.interaction;
    invalidPenaltyInteraction.editReply = async (payload) => {
      invalidPenaltyReply = payload.content;
    };
    await appealInteractions.handleAppealModal(invalidPenaltyInteraction);
    const invalidPenaltyAppeal = db.db.prepare('SELECT * FROM appeals WHERE user_id = ?').get(applicantIds[3]);
    if (!invalidPenaltyReply.includes('whole number of hours') || invalidPenaltyAppeal) {
      throw new Error('A non-numeric remaining penalty time was accepted');
    }

    console.log('Guild status checkboxes, penalty hours, staff embed, and Owner/Officer DMs passed.');
  } finally {
    for (const userId of applicantIds) {
      db.db.prepare('DELETE FROM appeals WHERE user_id = ?').run(userId);
    }
    Object.assign(config, previousConfig);
  }
}

run().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
