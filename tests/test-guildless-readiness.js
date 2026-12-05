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
    `1${Date.now()}005`,
  ];
  const sentStaffDms = [];
  const sentStaffDmDescriptions = [];
  const sentApplicantDms = new Set();
  let submittedAppealEmbed;
  let sentMessageId = 0;

  config.ownerRoleId = 'test-owner-role';
  config.staffRoleId = 'test-notification-role';
  config.guildStaffRoleId = '';
  config.guildStaffUserIds = [];
  config.guildAppealChannelId = 'test-staff-channel';
  config.appealLogChannelId = '';

  const sendStaffDm = async (payload) => {
    sentStaffDms.push(payload.embeds[0].data.title);
    sentStaffDmDescriptions.push(payload.embeds[0].data.description);
  };
  const staffUsers = new Map([
    ['test-owner-user', sendStaffDm],
    ['test-officer-user', sendStaffDm],
    ['test-role-owner-user', sendStaffDm],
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

  async function openPenaltyHoursForm(userId, ready = false) {
    let prompt;
    const initialInteraction = makeInteraction(userId, ready, true);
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
      readinessLabel.component.max_values !== 2 ||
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
      !penaltyStatus?.value.includes('12 hours remaining') ||
      sentStaffDms.length !== 6 ||
      !sentStaffDms.slice(3).every((title) => title.includes('Applicant Under Guild Penalty')) ||
      !sentStaffDmDescriptions.slice(3).every((description) => description.includes('12 hours'))
    ) {
      throw new Error('Penalty status and remaining hours were not stored, shown, and sent to Owner/Officer DMs');
    }

    const combinedStatusFlow = await openPenaltyHoursForm(applicantIds[3], true);
    combinedStatusFlow.interaction.customId = combinedStatusFlow.modal.custom_id;
    combinedStatusFlow.interaction.fields = {
      getTextInputValue: (field) => field === 'appeal_input_guild_penalty_hours' ? '5' : '',
    };
    await appealInteractions.handleAppealModal(combinedStatusFlow.interaction);
    const combinedStatusAppeal = db.db.prepare('SELECT * FROM appeals WHERE user_id = ?').get(applicantIds[3]);
    if (
      combinedStatusAppeal?.guildless_ready !== 1 ||
      combinedStatusAppeal?.guild_penalty !== 1 ||
      combinedStatusAppeal?.guild_penalty_hours !== 5 ||
      sentStaffDms.length !== 9 ||
      !sentStaffDms.slice(6).every((title) => title.includes('Applicant Guild Status Update')) ||
      !sentStaffDmDescriptions.slice(6).every((description) => description.includes('5 hours'))
    ) {
      throw new Error('Both guild status checkboxes could not be selected and notified together');
    }

    let invalidPenaltyReply = '';
    const invalidPenaltyFlow = await openPenaltyHoursForm(applicantIds[4]);
    invalidPenaltyFlow.interaction.customId = invalidPenaltyFlow.modal.custom_id;
    invalidPenaltyFlow.interaction.fields = {
      getTextInputValue: (field) => field === 'appeal_input_guild_penalty_hours' ? 'unknown' : '',
    };
    const invalidPenaltyInteraction = invalidPenaltyFlow.interaction;
    invalidPenaltyInteraction.editReply = async (payload) => {
      invalidPenaltyReply = payload.content;
    };
    await appealInteractions.handleAppealModal(invalidPenaltyInteraction);
    const invalidPenaltyAppeal = db.db.prepare('SELECT * FROM appeals WHERE user_id = ?').get(applicantIds[4]);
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
