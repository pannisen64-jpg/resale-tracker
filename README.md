# Resale tracker – phone version

The same app as the computer version (Add → BOUGHT/SKIP → SOLD/Cancelled, Stats,
buy check, rules, reference prices), but it runs entirely on your phone:

- Your data is a SQLite database stored **on the phone only** (in the browser's
  storage). Nothing is sent anywhere, and the app never contacts Vinted.
- Works **offline** once opened.
- Add it to your **Home Screen** and it opens full screen like an app.

## Getting it onto your phone

The files need to be on a website once, so your phone can download them.
This puts the app's code online, not your data. Free options:

- **Netlify Drop:** create a free account at netlify.com, open app.netlify.com/drop
  and drag the `vinted-tracker-phone` folder onto the page. You get an address
  like `https://something.netlify.app`.
- **GitHub Pages:** put the folder in a GitHub repository and turn on Pages.

Then on your phone:

- **iPhone:** open the address in **Safari**, tap Share → **Add to Home Screen**.
- **Android:** open it in **Chrome**, tap ⋮ → **Add to Home screen** / **Install app**.

Always open the app from the Home Screen icon. Your data belongs to that icon:
Safari, Chrome and other phones each have their own separate, empty copy.

## Backups (important)

Your data lives only on this phone. If you delete the app or clear browser data,
it's gone. Use **History → Export CSV** now and then and save the file
(Files, iCloud Drive, Google Drive, e-mail to yourself). **Import past sales**
reads that file back in, on this phone or a new one.

Moving from the computer version: export a CSV there, then import it here.
(Your rules and reference prices are set again in Settings.)

## Trying it on a computer first

It must be served over http (opening index.html directly won't work):

```
cd vinted-tracker-phone
python3 -m http.server 8000
```

then open http://localhost:8000.

## Updating the app later

Upload the new files to the same address, and change `VERSION` in `sw.js`
(e.g. `resale-v2`), so phones fetch the new copy. Open the app twice to see it.
Your data is not affected.

## Files

```
index.html, style.css, app.js   the screens
store.js                        database, rules, buy check, stats, CSV
sw.js, manifest.webmanifest     offline + Home Screen app
icons/                          app icons
vendor/sql-wasm.*               SQLite for the browser (sql.js, MIT licence)
```
