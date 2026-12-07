// Edit this file to change the channels. Secrets (API keys, Trakt username)
// come from environment variables — see .env.example.
//
// After a channel's settings change, the next build plans it again from the
// next movie on, and movies that break its rules come off the guide (past
// ones too), so changes show up right away.

// TMDB keywords for superhero movies ("superhero", "superhero team", Marvel's
// MCU and DC's DCEU), left out of the movie channels with `without_keywords`.
const NO_SUPERHEROES = '9715|155030|180547|229266';

// TMDB keywords of overly sexual movies, kept off every channel (see
// `exclude`). Look up more at https://www.themoviedb.org/search/keyword?query=...
const SEXUAL = [
  170827, // sex comedy
  352329, // sexy comedy
  302868, // erotic comedy
  298666, // erotic romance
  256466, // erotic
  1664, // eroticism
  207767, // erotic thriller
  155477, // softcore
  281741, // nudity
  244229, // nude swimming
  354470, // sex scene
  267122, // sex
  172454, // casual sex
  204207, // sexual relationship
  11316, // sexual humor
  375915, // raunchy
  459, // sexual obsession
  162804, // sexual awakening
  189464, // exploring sexuality
  197758, // female sexuality
  156777, // teenage sexuality
  208445, // virginity
  7476, // older woman seduces younger guy
  33679, // unprotected sex
  33451, // masturbation
  158713, // bdsm
  1817, // orgy
  217311, // sex party
  155262, // threesome
  9838, // nymphomaniac
  197505, // nymphomania
  5906, // sex addiction
  7344, // porn star
  183728, // sex tape
  4378, // striptease
  155857, // strip tease
  156260, // stripping
  14595, // lap dance
  155740, // sex toy
  11530, // sexual freedom
  3190, // menage a trois
];

// Only movies rated G, PG or PG-13 in the US. Keywords miss many raunchy
// comedies and steamy dramas; their R rating doesn't.
const NOT_R_RATED = { certification_country: 'US', certification: 'G|PG|PG-13' };

// The movie channels mix release years: mostly 2010s, some older movies and
// a few recent ones. `share` is each range's part of a day's movies; if a
// range runs short (few movies with Albanian subtitles), any year fills in.
const ERAS = [
  { name: '2010–2021', share: 0.6, from: '2010-01-01', to: '2021-12-31' },
  { name: 'before 2010', share: 0.25, to: '2009-12-31' },
  { name: '2022 and newer', share: 0.15, from: '2022-01-01' },
];

export default {
  addon: {
    id: 'community.cabletv',
    version: '1.4.0',
    name: 'Cable TV',
    description: 'Daily movie channels: movies with Albanian subtitles, and classic Albanian films.',
  },

  // Lineups change once a day, at midnight in this timezone.
  timezone: 'Europe/Tirane',

  // Where the TV box is (ISO 3166 code): YouTube videos blocked there are left out.
  country: 'AL',

  // Language for titles and descriptions from TMDB.
  language: 'en-US',

  // A movie is only listed if OpenSubtitles has subtitles in one of these
  // languages (ISO 639-2 codes; Albanian is "alb" / "sqi").
  subtitleLanguages: ['alb', 'sqi'],

  // Never shown on any channel, Favorites included.
  exclude: {
    // TMDB collections (whole series), from https://www.themoviedb.org/collection/<id>.
    collections: [
      8945, // Mad Max (Mad Max 1–3, Fury Road, Furiosa)
      131635, // The Hunger Games
      63043, // Tron
      1709, // Planet of the Apes (1968-1973)
      173710, // Planet of the Apes (Rise, Dawn, War, Kingdom)
      121938, // The Hobbit
      119, // The Lord of the Rings
      192492, // Jack Ryan (Tom Clancy)
      2980, // Ghostbusters
      934765, // Rebel Moon
    ],
    // TMDB keywords.
    keywords: SEXUAL,
    // Single movies, by TMDB id (https://www.themoviedb.org/movie/<id>).
    movies: [
      884605, // No Hard Feelings
      869, // Planet of the Apes (2001)
      1317288, // Marty Supreme
      724495, // The Woman King
      701387, // Bugonia
      604, // The Matrix Reloaded (the first Matrix stays)
      605, // The Matrix Revolutions
      624860, // The Matrix Resurrections
      55931, // The Animatrix
      839033, // The Lord of the Rings: The War of the Rohirrim
      787699, // Wonka
      4614, // The Sum of All Fears (Tom Clancy)
      137094, // Jack Ryan: Shadow Recruit (Tom Clancy)
      567189, // Tom Clancy's Without Remorse
      1380291, // Tom Clancy's Jack Ryan: Ghost War
      43074, // Ghostbusters (2016)
      501979, // Bill & Ted Face the Music
    ],
  },

  // Channels play movies back to back, like TV. Each build plans the schedule
  // up to the end of tomorrow, so the guide always shows what's coming.
  // A movie's slot is its runtime rounded up to this many minutes, so start
  // times look like TV listings (20:15, 22:30, ...).
  slotMinutes: 5,
  // Used when a movie has no runtime.
  defaultRuntimeMinutes: 110,

  // How many past days the TV guide (guide.json) keeps for catch-up.
  guideDays: 7,

  // Try not to repeat a movie on the same channel within this many days, or on
  // two different channels within this many days of each other. A channel short
  // of movies repeats the ones it showed longest ago first.
  avoidRepeatsDays: 14,
  avoidRepeatsAcrossChannelsDays: 3,

  // "Previously Shown" row: movies from past lineups, newest first,
  // filterable by channel. Set archiveDays to 0 to turn it off.
  archive: { name: 'Cable · Previously Shown', archiveDays: 30 },

  // Channel numbers in the Nuvio Cable app follow this order, so new
  // channels go at the end.
  channels: [
    {
      id: 'favorites',
      name: 'Cable · Favorites',
      // Uses TRAKT_USERNAME and TRAKT_LIST from the environment. When the list
      // can't fill a day, the other channels' hand-picked movies fill the rest.
      source: { type: 'trakt', fill: 'picks' },
    },
    {
      id: 'action',
      name: 'Cable · Action',
      source: {
        type: 'tmdb',
        // How deep into the popularity ranking (per era) to pick from. Action
        // goes deepest (with fewer votes needed), for the most variety.
        pages: 60,
        params: { with_genres: '28', sort_by: 'popularity.desc', 'vote_count.gte': 200, without_genres: '16', without_keywords: NO_SUPERHEROES },
        eras: ERAS,
        picks: {
          share: 0.25,
          collections: [
            556, // Spider-Man (Tobey Maguire, 2002-2007)
            84, // Indiana Jones
          ],
          movies: [
            // James Bond: Pierce Brosnan and Daniel Craig
            710, 714, 36643, 36669, // GoldenEye, Tomorrow Never Dies, The World Is Not Enough, Die Another Day
            36557, 10764, 37724, 206647, 370172, // Casino Royale, Quantum of Solace, Skyfall, Spectre, No Time to Die
            9334, // The Scorpion King
            857, // Saving Private Ryan (Tom Hanks)
          ],
        },
      },
    },
    {
      id: 'comedy',
      name: 'Cable · Comedy',
      source: {
        type: 'tmdb',
        pages: 30,
        // No romantic comedies (those are on Drama), and nothing R-rated.
        params: {
          with_genres: '35',
          sort_by: 'popularity.desc',
          'vote_count.gte': 300,
          without_genres: '16|10749',
          without_keywords: NO_SUPERHEROES,
          ...NOT_R_RATED,
        },
        eras: ERAS,
        // Hand-picked comedies still need a G, PG or PG-13 rating here.
        picks: {
          share: 0.3,
          collections: [
            96665, // Dumb and Dumber
          ],
          movies: [
            854, 37165, // The Mask, The Truman Show
            9614, 11017, 10663, 9032, 1824, 9339, 38365, 2022, 9506, 9291, 50546, // Adam Sandler: Happy Gilmore, Billy Madison, The Waterboy, Big Daddy, 50 First Dates, Click, Grown Ups, Mr. Deeds, Anger Management, The Longest Yard, Just Go with It
            9398, 9384, 9472, 116741, 1597, 1593, // Owen Wilson, Vince Vaughn: Zoolander, Starsky & Hutch, DodgeBall, The Internship, Meet the Parents, Night at the Museum
            788, 8844, 9574, 9530, 879, // Robin Williams: Mrs. Doubtfire, Jumanji, Flubber, RV, Hook
            2280, 8488, // Big (Tom Hanks), Hitch (Will Smith)
          ],
        },
      },
    },
    {
      id: 'thriller',
      name: 'Cable · Thriller',
      source: {
        type: 'tmdb',
        pages: 30,
        params: { with_genres: '53', sort_by: 'popularity.desc', 'vote_count.gte': 300, without_genres: '16', without_keywords: NO_SUPERHEROES },
        eras: ERAS,
      },
    },
    {
      id: 'stars',
      name: 'Cable · Stars',
      source: {
        type: 'tmdb',
        pages: 30,
        // Action, thriller and crime movies with Denzel Washington, Jean-Claude
        // Van Damme, Steven Seagal, Tom Cruise, Liam Neeson, Vin Diesel, Jason
        // Statham, Will Smith, Jackie Chan, Nicolas Cage and Sylvester Stallone.
        // No animation or family movies (voice roles, Pink Panther); the
        // hand-picked ones below come on top.
        params: {
          with_cast: '5292|15111|23880|500|3896|12835|976|2888|18897|2963|16483',
          with_genres: '28|53|80',
          without_genres: '16|10751',
          without_keywords: NO_SUPERHEROES,
          sort_by: 'vote_count.desc',
          'vote_count.gte': 50, // low, to get every movie they made
        },
        eras: ERAS,
        picks: {
          share: 0.35,
          collections: [
            87359, // Mission: Impossible
            531330, // Top Gun, Top Gun: Maverick
            90863, // Rush Hour 1-3
            90306, // Ghost Rider 1-2
            2794, // Riddick (Pitch Black, The Chronicles of Riddick, Riddick)
            1575, // Rocky
            5039, // Rambo
            126125, // The Expendables
            86055, // Men in Black
            14890, // Bad Boys
            52984, // National Treasure
          ],
          movies: [
            10483, // Death Race (Jason Statham)
            7451, 47971, 10022, 9381, 274854, // Vin Diesel: xXx, xXx: Return of Xander Cage, The Pacifier, Babylon A.D., The Last Witch Hunter
            75780, 137113, 180, 1538, 616, 37834, 2119, 74, // Tom Cruise: Jack Reacher, Edge of Tomorrow, Minority Report, Collateral, The Last Samurai, Knight and Day, Days of Thunder, War of the Worlds
            602, 6479, 2048, 8960, 9798, // Will Smith: Independence Day, I Am Legend, I Robot, Hancock, Enemy of the State
            9056, 33542, 8584, 6038, 8697, 11134, 12207, 38575, // Jackie Chan: Police Story, Rumble in the Bronx, Shanghai Noon/Knights, Who Am I?, Supercop, Drunken Master II, The Karate Kid
            9802, 754, 1701, 9679, 1738, 13811, 12100, 27022, // Nicolas Cage: The Rock, Face/Off, Con Air, Gone in Sixty Seconds, Next, Knowing, Windtalkers, The Sorcerer's Apprentice
            9350, 9739, 9874, 9618, 11228, 107846, // Stallone: Cliffhanger, Demolition Man, Cobra, Tango & Cash, Daylight, Escape Plan
          ],
        },
      },
    },
    {
      id: 'drama',
      name: 'Cable · Drama',
      source: {
        type: 'tmdb',
        pages: 30,
        // Emotional movies: romance, romantic comedies, family and life
        // stories. No action, crime, thrillers, mysteries, horror, war,
        // sci-fi or westerns, no animation, and nothing R-rated.
        params: {
          with_genres: '18|10749',
          without_genres: '28|80|53|9648|27|10752|878|37|16|99|10770',
          sort_by: 'popularity.desc',
          'vote_count.gte': 300,
          ...NOT_R_RATED,
        },
        eras: ERAS,
        // Hand-picked ones still need a G, PG or PG-13 rating here.
        picks: {
          share: 0.25,
          movies: [
            13, 8358, 594, 640, 858, 9489, 568, // Tom Hanks: Forrest Gump, Cast Away, The Terminal, Catch Me If You Can, Sleepless in Seattle, You've Got Mail, Apollo 13
            207, 10312, 2277, // Robin Williams: Dead Poets Society, Patch Adams, Bicentennial Man
            1402, 14306, // The Pursuit of Happyness (Will Smith), Marley & Me (Owen Wilson)
          ],
        },
      },
    },
    {
      id: 'animation',
      name: 'Cable · Animation',
      source: {
        type: 'tmdb',
        pages: 20,
        // Classic family animation from before 2010 (Shrek, Ice Age, Toy
        // Story, The Lion King...): Western studios only (no anime), no
        // shorts or TV specials.
        params: {
          with_genres: '16,10751',
          without_genres: '10770',
          'primary_release_date.lte': '2009-12-31',
          with_original_language: 'en|fr|de|it|es',
          'with_runtime.gte': 60,
          sort_by: 'popularity.desc',
          'vote_count.gte': 100,
        },
      },
    },
    {
      id: 'shqip',
      name: 'Cable · Filma Shqiptarë',
      source: {
        type: 'youtube',
        // Classic Albanian films that play from YouTube. Needs YOUTUBE_API_KEY.
        // Playlists by id: the part after "list=" in a playlist's link. Every
        // build reads them again, so films added or removed show up the next day.
        playlists: [
          'PLFvKP78VY67g', // NewWay Movies: Albanian Kinostudio classics
        ],
        // Shorter videos (trailers, clips) are left out.
        minMinutes: 40,
        // Posters and stories come from TMDB when a film is found there: a film
        // in this original language, shown by its original (Albanian) title.
        originalLanguage: 'sq',
        // Films found wrong on TMDB, or not at all: YouTube video id -> TMDB id
        // (null: use the video's own title, thumbnail and description).
        tmdb: {
          'Ibe-8-9hT1Y': 391282, // Njësiti guerril (1969), spelled "Njesiti Gueril" on YouTube
        },
        // Videos to leave out, by YouTube video id (youtube.com/watch?v=<id>).
        skip: [],
      },
    },
  ],
};
