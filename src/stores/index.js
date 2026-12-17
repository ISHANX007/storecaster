// Every store storecaster can publish to, in the order they run and are shown.

import googlePlay from './google-play.js';
import amazon from './amazon.js';
import samsung from './samsung.js';
import huawei from './huawei.js';
import indus from './indus.js';
import github from './github.js';
import telegram from './telegram.js';

export const STORES = Object.fromEntries([googlePlay, amazon, samsung, huawei, indus, github, telegram].map((s) => [s.id, s]));

/** Accept a few spellings people use on the command line: play, google-play, galaxy, appgallery... */
const ALIASES = {
  play: 'googlePlay', google: 'googlePlay', 'google-play': 'googlePlay', googleplay: 'googlePlay', gp: 'googlePlay',
  amazon: 'amazon', 'amazon-appstore': 'amazon',
  samsung: 'samsung', galaxy: 'samsung', 'galaxy-store': 'samsung',
  huawei: 'huawei', appgallery: 'huawei',
  indus: 'indus', phonepe: 'indus',
  github: 'github', gh: 'github', releases: 'github',
  telegram: 'telegram', tg: 'telegram',
};

export function storeId(name) {
  if (STORES[name]) return name;
  return ALIASES[String(name).toLowerCase()];
}
