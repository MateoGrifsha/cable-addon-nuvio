// Edit this file to change the channels. Secrets (API keys, Trakt username)
// come from environment variables — see .env.example.

// TMDB keywords for superhero movies ("superhero", "superhero team", Marvel's
// MCU and DC's DCEU), left out of the TMDB channels with `without_keywords`.
// Animated movies (genre 16) are left out too, with `without_genres`.
const NO_SUPERHEROES = '9715|155030|180547|229266';

export default {
  addon: {
    id: 'community.cabletv',
    version: '1.2.0',
    name: 'Cable TV',
    description: 'Daily movie channels, only titles with Albanian subtitles.',
  },

  // Lineups change once a day, at midnight in this timezone.
  timezone: 'Europe/Tirane',

  // Language for titles and descriptions from TMDB.
  language: 'en-US',

  // A movie is only listed if OpenSubtitles has subtitles in one of these
  // languages (ISO 639-2 codes; Albanian is "alb" / "sqi").
  subtitleLanguages: ['alb', 'sqi'],

  // Channels play movies back to back, like TV. Each build plans the schedule
  // up to the end of tomorrow, so the guide always shows what's coming.
  // A movie's slot is its runtime rounded up to this many minutes, so start
  // times look like TV listings (20:15, 22:30, ...).
  slotMinutes: 5,
  // Used when a movie has no runtime.
  defaultRuntimeMinutes: 110,

  // How many past days the TV guide (guide.json) keeps for catch-up.
  guideDays: 7,

  // Try not to repeat a movie on the same channel within this many days.
  avoidRepeatsDays: 7,

  // "Previously Shown" row: movies from past lineups, newest first,
  // filterable by channel. Set archiveDays to 0 to turn it off.
  archive: { name: 'Cable · Previously Shown', archiveDays: 30 },

  channels: [
    {
      id: 'favorites',
      name: 'Cable · Favorites',
      // Uses TRAKT_USERNAME and TRAKT_LIST from the environment.
      source: { type: 'trakt' },
    },
    {
      id: 'action',
      name: 'Cable · Action',
      source: {
        type: 'tmdb',
        pages: 30, // how deep into the popularity ranking to pick from
        params: { with_genres: '28', sort_by: 'popularity.desc', 'vote_count.gte': 300, without_genres: '16', without_keywords: NO_SUPERHEROES },
      },
    },
    {
      id: 'comedy',
      name: 'Cable · Comedy',
      source: {
        type: 'tmdb',
        pages: 30,
        params: { with_genres: '35', sort_by: 'popularity.desc', 'vote_count.gte': 300, without_genres: '16', without_keywords: NO_SUPERHEROES },
      },
    },
    {
      id: 'thriller',
      name: 'Cable · Thriller',
      source: {
        type: 'tmdb',
        pages: 30,
        params: { with_genres: '53', sort_by: 'popularity.desc', 'vote_count.gte': 300, without_genres: '16', without_keywords: NO_SUPERHEROES },
      },
    },
    {
      id: 'stars',
      name: 'Cable · Stars',
      source: {
        type: 'tmdb',
        pages: 15,
        // Action, thriller and crime movies with Denzel Washington, Jean-Claude
        // Van Damme, Steven Seagal, Tom Cruise (Mission: Impossible), Liam Neeson
        // (Taken), Vin Diesel and Jason Statham (Fast & Furious). No animation
        // or family movies (voice roles, Pink Panther).
        params: {
          with_cast: '5292|15111|23880|500|3896|12835|976',
          with_genres: '28|53|80',
          without_genres: '16|10751',
          without_keywords: NO_SUPERHEROES,
          sort_by: 'vote_count.desc',
          'vote_count.gte': 200,
        },
      },
    },
  ],
};
