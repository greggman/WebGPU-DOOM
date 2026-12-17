// Cheat codes. The player types a sequence; a rolling buffer of recent keys is
// matched against each one. Effects mutate the player directly; level warp and
// music go through callbacks. Only fed from live play (never an attract demo),
// so demo playback is unaffected. Confirmation text is our own plain wording.

import { MF, WP } from './info.js';
import { P_GivePower } from './p_inter.js';
import { SK_MEDIUM, SK_NIGHTMARE, type PPlayer } from './p_local.js';

export interface CheatEnv {
  /** Warp to episode/map. Return false when the map does not exist in the WAD. */
  warp?: (episode: number, map: number) => boolean | void;
  /** Switch music track. Return false when the track lump does not exist in the WAD. */
  music?: (name: string) => boolean | void;
  revealMap?: () => void; // iddt
  /** Current gameskill (0..4). Nightmare! disables gameplay cheats as in vanilla DOOM. */
  skill?: () => number;
  /** Whether a weapon exists in the loaded WAD (excludes Plasma/BFG/SSG in shareware). */
  weaponAvailable?: (weapon: number) => boolean;
}

const buf: string[] = [];
const MAXLEN = 10;

/** Clear the rolling cheat-key buffer (used by tests or level resets). */
export function M_ResetCheatBuffer(): void {
  buf.length = 0;
}

function giveArsenal(player: PPlayer, keys: boolean, env: CheatEnv): void {
  player.armorPoints = 200;
  player.armorType = 2;
  for (let i = 0; i < WP.wp_nochange; i++) {
    const available = env.weaponAvailable ? env.weaponAvailable(i) : i < WP.wp_supershotgun;
    if (available) player.weaponOwned[i] = true;
  }
  for (let i = 0; i < player.ammo.length; i++) player.ammo[i] = player.maxAmmo[i];
  if (keys) for (let i = 0; i < player.cards.length; i++) player.cards[i] = true;
}

/** Feed one typed character (letters/digits) to the cheat matcher. */
export function M_CheatKey(ch: string, player: PPlayer, env: CheatEnv): void {
  if (!/^[a-z0-9]$/.test(ch)) return;
  buf.push(ch);
  while (buf.length > MAXLEN) buf.shift();
  const s = buf.join('');
  const say = (m: string): void => { player.message = m; };
  const mo = player.mo;

  // Vanilla DOS DOOM 1.9 / Chocolate Doom (st_stuff.c & am_map.c):
  // In Nightmare! (sk_nightmare), only idclev and iddt remain enabled;
  // all gameplay cheats (iddqd, idkfa, idfa, idclip/idspispopd, idchoppers,
  // idbehold*, idmypos, idmus) are disabled.
  if (s.endsWith('iddt')) {
    env.revealMap?.(); // toggles thing markers on the automap
    return;
  }
  const clev = s.match(/idclev(\d)(\d)$/);
  if (clev) {
    if (env.warp) {
      const ok = env.warp(Number(clev[1]), Number(clev[2]));
      if (ok !== false) say('Changing Level...');
    }
    return;
  }

  if ((env.skill?.() ?? SK_MEDIUM) === SK_NIGHTMARE) return;

  if (s.endsWith('iddqd')) {
    player.cheatGod = !player.cheatGod;
    if (player.cheatGod) { player.health = 100; if (mo) mo.health = 100; }
    say(player.cheatGod ? 'GOD MODE ON' : 'GOD MODE OFF');
  } else if (s.endsWith('idkfa')) {
    giveArsenal(player, true, env);
    say('ALL WEAPONS, AMMO AND KEYS');
  } else if (s.endsWith('idfa')) {
    giveArsenal(player, false, env);
    say('ALL WEAPONS AND AMMO');
  } else if (s.endsWith('idclip') || s.endsWith('idspispopd')) {
    player.cheatNoClip = !player.cheatNoClip;
    if (mo) {
      if (player.cheatNoClip) mo.flags |= MF.MF_NOCLIP;
      else mo.flags &= ~MF.MF_NOCLIP;
    }
    say(player.cheatNoClip ? 'NOCLIP ON' : 'NOCLIP OFF');
  } else if (s.endsWith('idchoppers')) {
    player.weaponOwned[WP.wp_chainsaw] = true;
    // Vanilla st_stuff.c quirk: idchoppers sets powers[pw_invulnerability] = true (1 tic).
    player.powers[0] = 1;
    say('CHAINSAW');
  } else if (s.endsWith('idmypos')) {
    if (mo) {
      const angle = Math.round((mo.angle >>> 0) / 4294967296 * 360) % 360;
      say(`X ${mo.x >> 16}  Y ${mo.y >> 16}  ANGLE ${angle}`);
    }
  } else if (s.endsWith('idbehold')) {
    say('inVuln, Str, Inviso, Rad, Allmap, or Lite-amp');
  } else {
    let m: RegExpMatchArray | null;
    if ((m = s.match(/idbehold([vsiral])$/))) {
      const power = 'vsiral'.indexOf(m[1]);
      if (player.powers[power]) {
        player.powers[power] = 0;
        if (power === 2 && mo) mo.flags &= ~MF.MF_SHADOW;
      } else {
        P_GivePower(player, power);
      }
      say('Power-up Toggled');
    } else if ((m = s.match(/idmus(\d)(\d)$/))) {
      if (env.music) {
        const ok = env.music(`D_E${m[1]}M${m[2]}`);
        say(ok === false ? 'IMPOSSIBLE SELECTION' : 'MUSIC CHANGED');
      }
    }
  }
}
