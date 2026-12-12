// Account + sync through Firebase (Google sign-in, one Firestore document per user).
// Synced: playlists, favourites, library list (metadata only, never audio files).
import { initializeApp } from "firebase/app";
import { getAuth, onAuthStateChanged, signInWithCredential, signInWithPopup, signInWithRedirect, getRedirectResult,
  GoogleAuthProvider, signOut, indexedDBLocalPersistence, initializeAuth, browserPopupRedirectResolver } from "firebase/auth";
import { getFirestore, doc, onSnapshot, setDoc } from "firebase/firestore";
import { FirebaseAuthentication } from "@capacitor-firebase/authentication";
import { isNative } from "./platform.js";

let auth, fs, unsubDoc, pushTimer, applying = false;
export const account = { user: null, status: "off", lastSync: 0, error: "" };
const subs = new Set();
export const onAccount = (f) => { subs.add(f); return () => subs.delete(f); };
const emit = () => subs.forEach((f) => f(account));

let hooks = { collect: async () => ({}), apply: async () => {} };
export function configured() { return !!window.EMBER_CONFIG?.firebase?.apiKey; }

export function initSync(h) {
  hooks = h;
  if (!configured()) { account.status = "off"; emit(); return; }
  try {
    const app = initializeApp(window.EMBER_CONFIG.firebase);
    auth = isNative ? initializeAuth(app, { persistence: indexedDBLocalPersistence })
      : initializeAuth(app, { persistence: indexedDBLocalPersistence, popupRedirectResolver: browserPopupRedirectResolver });
    fs = getFirestore(app);
    if (!isNative) getRedirectResult(auth).catch(() => {});
    onAuthStateChanged(auth, (u) => {
      account.user = u ? { uid: u.uid, name: u.displayName || u.email, email: u.email, photo: u.photoURL } : null;
      account.status = u ? "syncing" : "signedout";
      emit();
      unsubDoc?.(); unsubDoc = null;
      if (u) listen(u.uid);
    });
  } catch (e) { account.status = "error"; account.error = e.message; emit(); }
}

export async function signIn() {
  if (!auth) throw new Error("Синхронизация ещё не настроена");
  if (isNative) {
    const r = await FirebaseAuthentication.signInWithGoogle({ skipNativeAuth: true });
    const cred = GoogleAuthProvider.credential(r.credential?.idToken, r.credential?.accessToken);
    await signInWithCredential(auth, cred);
    return;
  }
  const p = new GoogleAuthProvider();
  p.setCustomParameters({ prompt: "select_account" });
  try { await signInWithPopup(auth, p); }
  catch (e) {
    if (["auth/popup-blocked", "auth/operation-not-supported-in-this-environment", "auth/cancelled-popup-request"].includes(e.code)) await signInWithRedirect(auth, p);
    else if (e.code !== "auth/popup-closed-by-user") throw e;
  }
}

export async function logOut() {
  unsubDoc?.(); unsubDoc = null;
  if (isNative) await FirebaseAuthentication.signOut().catch(() => {});
  await signOut(auth);
}

function listen(uid) {
  let first = true;
  unsubDoc = onSnapshot(doc(fs, "users", uid), async (snap) => {
    if (snap.metadata.hasPendingWrites) return;
    applying = true;
    try {
      const remote = snap.exists() ? snap.data() : null;
      const local = await hooks.collect();
      const merged = merge(local, remote);
      await hooks.apply(merged);
      account.status = "ok"; account.lastSync = Date.now(); emit();
      if (first || !remote || changed(merged, remote)) push(true);
    } catch (e) { account.status = "error"; account.error = e.message; emit(); }
    finally { applying = false; first = false; }
  }, (e) => { account.status = "error"; account.error = e.code === "permission-denied" ? "Нет доступа к базе: проверь правила Firestore" : e.message; emit(); });
}

// Call after any local change to playlists / library.
export function push(now = false) {
  if (!auth?.currentUser || applying) return;
  clearTimeout(pushTimer);
  pushTimer = setTimeout(async () => {
    try {
      const data = await hooks.collect();
      await setDoc(doc(fs, "users", auth.currentUser.uid), { ...data, updatedAt: Date.now() });
      account.status = "ok"; account.lastSync = Date.now(); emit();
    } catch (e) { account.status = "error"; account.error = e.message; emit(); }
  }, now ? 50 : 1500);
}

const sig = (d) => JSON.stringify([(d.playlists || []).map((p) => p.id + p.updatedAt).sort(), (d.library || []).map((t) => t.id).sort(), Object.keys(d.deleted || {}).sort()]);
const changed = (a, b) => sig(a) !== sig(b);

// Newest wins per playlist; library is a union; deletions are remembered for 60 days.
function merge(local, remote) {
  if (!remote) return local;
  const deleted = { ...(remote.deleted || {}), ...(local.deleted || {}) };
  const cutoff = Date.now() - 60 * 864e5;
  for (const k in deleted) if (deleted[k] < cutoff) delete deleted[k];
  const pl = new Map();
  for (const p of [...(remote.playlists || []), ...(local.playlists || [])]) {
    const cur = pl.get(p.id);
    if (!cur || (p.updatedAt || 0) > (cur.updatedAt || 0)) pl.set(p.id, p);
  }
  const lib = new Map();
  for (const t of [...(remote.library || []), ...(local.library || [])]) if (!lib.has(t.id)) lib.set(t.id, t);
  const alive = (id, ts) => !(deleted[id] && deleted[id] >= (ts || 0));
  return {
    playlists: [...pl.values()].filter((p) => alive(p.id, p.updatedAt)),
    library: [...lib.values()].filter((t) => alive(t.id, t.addedAt)),
    deleted
  };
}
