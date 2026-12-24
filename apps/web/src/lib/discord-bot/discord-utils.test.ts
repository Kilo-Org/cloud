import { buildDiscordMessageLink, stripDiscordBotMention } from './discord-utils';

describe('discord-utils', () => {
  it('strips the bot mention in canonical and nickname forms', () => {
    expect(stripDiscordBotMention('<@111111111111111111> hello', '111111111111111111')).toBe(
      'hello'
    );
    expect(stripDiscordBotMention('<@!111111111111111111> hello', '111111111111111111')).toBe(
      'hello'
    );
  });

  it('does not strip mentions when the bot ID is malformed', () => {
    expect(stripDiscordBotMention('<@bot/1> hello', 'bot/1')).toBe('<@bot/1> hello');
  });

  it('rejects malformed message link IDs', () => {
    expect(() => buildDiscordMessageLink('111111111111111111', '2/../3', '4')).toThrow(
      'Invalid Discord channel ID'
    );
  });
});
