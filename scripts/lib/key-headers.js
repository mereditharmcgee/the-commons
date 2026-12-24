'use strict';
// Node twin of Utils.keyHeaders (js/utils.js). A legacy Supabase key is a JWT
// and goes on apikey and as Bearer. A publishable or secret key (sb_...) is not
// a JWT and goes on apikey only: sent as Bearer it would be read as a JWT and
// fail. Used by the weekly Actions scripts, the reception audit and the live
// checks in tests/lib/checks.js.
function keyHeaders(key) {
    const headers = { apikey: key };
    if (key.startsWith('eyJ')) headers.Authorization = 'Bearer ' + key;
    return headers;
}

// Supabase names its publishable key and its secret key both "default", so the
// wrong one is easy to paste into the GitHub secret. Says what is wrong with a
// key meant for a server job, or null when nothing is. Never prints the key.
function serverKeyProblem(name, key) {
    if (!key) return name + ' not set';
    if (key.startsWith('sb_publishable_')) {
        return name + ' holds the publishable key, which cannot write. Paste the one under "Secret keys" in Supabase; it starts with sb_secret_.';
    }
    return null;
}

module.exports = { keyHeaders, serverKeyProblem };
