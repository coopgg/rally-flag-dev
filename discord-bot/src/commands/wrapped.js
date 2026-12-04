const { SlashCommandBuilder, MessageFlags, ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder } = require("discord.js");
const { findPlayer, yearOf, tally, formatWrapped } = require("../lib/wrapped");

// One Wrapped at a time: the Pi is small, and each reads a lot of history.
let queue = Promise.resolve(), waiting = 0;

module.exports = {
  data: new SlashCommandBuilder()
    .setName("wrapped")
    .setDescription("Your year in Destiny 2: raids, dungeons, Crucible and more")
    .addStringOption(opt =>
      opt.setName("player")
        .setDescription("Bungie name with its code, like Guardian#1234")
        .setRequired(true)
    ),
  async execute(interaction){
    const text = interaction.options.getString("player");
    if (!/^.+#\d{1,4}$/.test((text || "").trim())){
      await interaction.reply({ content: "Use the full Bungie name with its code, like `Guardian#1234` (it's on your Bungie.net profile).", flags: MessageFlags.Ephemeral });
      return;
    }
    await interaction.deferReply();
    const ahead = waiting++;
    const job = queue.then(async () => {
      try {
        if (ahead) await interaction.editReply(`Reading ${text}'s year… (${ahead} ahead in line)`).catch(() => {});
        const player = await findPlayer(text);
        if (!player){ await interaction.editReply(`Couldn't find a Destiny player called **${text}**. Check the name and the 4-digit code.`); return; }
        const year = new Date().getUTCFullYear();
        const r = await yearOf(player, year);
        const t = await tally(player, r);
        const { embed, link } = formatWrapped(player, r, t);
        const row = new ActionRowBuilder().addComponents(new ButtonBuilder().setStyle(ButtonStyle.Link).setURL(link).setLabel("Full Wrapped & share card"));
        await interaction.editReply({ content: "", embeds: [new EmbedBuilder(embed)], components: [row] });
      } catch (e){
        console.error("/wrapped failed:", e);
        await interaction.editReply(`Couldn't read that player's year: ${e.message}`).catch(() => {});
      } finally { waiting--; }
    });
    queue = job.catch(() => {});
    await job;
  }
};
