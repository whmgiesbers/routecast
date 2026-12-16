# Routecast: ride weather

Wind, rain and temperature along your GPX route, timed to your pace.

## Put it online (GitHub Pages, free, about 5 minutes)

1. Sign in at github.com (create a free account if needed).
2. Click **+ → New repository**. Name it `routecast`, set it to **Public**, and click **Create repository**.
3. On the new repo page, click **uploading an existing file**. Drag in everything from this folder: `index.html`, `app.js`, `sw.js`, `manifest.webmanifest`, and the `icons` and `lib` folders. Click **Commit changes**.
4. Go to **Settings → Pages**. Under "Build and deployment", choose **Deploy from a branch**, then branch **main** and folder **/ (root)**. Click **Save**.
5. After a minute or two, your app is live at `https://YOUR-USERNAME.github.io/routecast/`.

## Install on Android

1. Open that address in **Chrome** on your phone.
2. Tap **⋮ → Add to Home screen → Install**.
3. Open Routecast from the home screen. It runs full screen like a normal app.

Once it's installed, Routecast also shows up in Android's **Share** menu. You can share a GPX export from Komoot, Strava, Garmin Connect or a file manager straight into it.

## Notes

- Your routes and settings are stored only on your phone. The repo holds just the app code.
- Forecasts come from Open-Meteo, which is free for personal use and needs no account or API key. By default the app combines KNMI, DWD ICON, ECMWF and Météo-France. You can change this under *Rider & forecast settings*.
- Pace model: on the *Power* card you set average watts per part of the route, by km (for example km 0–400: 130 W flat, 150 W climbing). Each route keeps its own ranges; a new route starts with one range of 130 W / 150 W. Climbing watts apply from a 2 % gradient, blended in from flat watts between 0 and 2 %. Descents use your flat watts. Together with rider + bike weight (under *Rider & forecast settings*) the app works out your speed on the flat, on climbs, on descents and into or with the wind. Descent speed is capped at 50 km/h.
- To update the app later, upload the changed files to the repo again. The phone picks them up the next time you open the app with a connection.
