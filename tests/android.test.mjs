// android.test.mjs — the Android app (android/) and the site agree on who it is and which version
// is newest, and the web app offers a newer APK only when there is one.
import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const read = (p) => readFile(new URL(`../${p}`, import.meta.url), "utf8");
const { rememberShell, installedShell, shouldOffer } = await import("../js/ui/apk-update.js");

test("apk.json names the version android/app/build.gradle builds", async () => {
  const gradle = await read("android/app/build.gradle");
  const apk = JSON.parse(await read("apk.json"));
  assert.equal(Number(gradle.match(/def shellVersion = (\d+)/)[1]), apk.versionCode);
  assert.equal(gradle.match(/versionName '([^']+)'/)[1], apk.versionName);
  assert.match(apk.url, /releases\/latest\/download\/boca0\.apk$/);
});

test("the site vouches for the app's signing key, and the app for the site", async () => {
  const links = JSON.parse(await read(".well-known/assetlinks.json"));
  assert.equal(links[0].target.package_name, "app.boca0.diario");
  assert.match(links[0].target.sha256_cert_fingerprints[0], /^([0-9A-F]{2}:){31}[0-9A-F]{2}$/);
  const gradle = await read("android/app/build.gradle");
  assert.match(gradle, /applicationId 'app\.boca0\.diario'/);
  assert.match(gradle, /def host = 'ai-calorie-tracker-gules\.vercel\.app'/);
  const manifest = await read("android/app/src/main/AndroidManifest.xml");
  assert.match(manifest, /trusted\.DEFAULT_URL" android:value="\$\{launchUrl\}"/);
  const vercel = JSON.parse(await read("vercel.json"));
  assert.ok(vercel.redirects.some((r) => r.source === "/apk" && /boca0\.apk$/.test(r.destination)));
});

test("the key is only in the repo encrypted, and the APK isn't deployed with the site", async () => {
  const enc = await readFile(new URL("../android/boca0-release.keystore.enc", import.meta.url));
  assert.equal(enc.subarray(0, 8).toString(), "Salted__", "openssl-encrypted");
  assert.match(await read(".vercelignore"), /^android$/m);
  assert.match(await read(".github/workflows/android.yml"), /secrets\.ANDROID_KEYSTORE_PASSWORD/);
});

test("the Android app's version is remembered from ?twa= and a newer one is offered once", () => {
  const store = new Map();
  const storage = { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => store.set(k, String(v)) };
  assert.equal(rememberShell({ href: "https://x.app/?twa=1" }, storage), 1);
  assert.equal(installedShell(storage), 1);
  assert.equal(rememberShell({ href: "https://x.app/?live=abc" }, storage), null, "not the Android app");
  assert.equal(shouldOffer(1, { versionCode: 2 }), true);
  assert.equal(shouldOffer(2, { versionCode: 2 }), false, "already the newest");
  assert.equal(shouldOffer(0, { versionCode: 2 }), false, "a browser, not the app");
  assert.equal(shouldOffer(1, { versionCode: 2 }, 2), false, "dismissed this version");
  assert.equal(shouldOffer(1, null), false);
});
