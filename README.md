# Fieldnote company workspace

A small company portal for team announcements, daily reports, attendance, and account roles. The interface uses Bootstrap 5; the server is Node.js and MySQL. phpMyAdmin is used to create and inspect the MySQL database.

## Run locally with XAMPP

1. Start **MySQL** in XAMPP. In phpMyAdmin, import `database.sql` (or run its SQL tab contents).
2. Install Node.js if needed. In this folder run `npm install`.
3. Start the site with `npm start` and open `http://localhost:3000`.
4. On the first start the server prints a one-time `admin` password. Save it; the admin account manages member roles. New registrations start with the Member role.

The default database settings match XAMPP (`127.0.0.1`, database `logs`, user `root`, blank password). To change them, set `DB_HOST`, `DB_NAME`, `DB_USER`, and `DB_PASSWORD` before starting Node. `PORT` can also be changed.

## Features

- **Admin:** live team status, daily report review, activity history, role changes, team announcements with optional PDF, read acknowledgements, and a printable daily attendance QR.
- **Worker:** QR check-in and check-out, daily work reports with optional PDF, team announcements, and read acknowledgements.
- **Post pages:** dedicated daily report and announcement feeds with older posts loaded in batches. Admins can browse all team reports; members see their own reports and current company announcements.
- **Accounts:** registrations collect an email address; admins can see team emails beside roles and attendance.
- **Quiet notifications:** choose the bell icon once to enable browser desktop notifications. New notices appear when the workspace is open in a background tab; they do not interrupt the active page. The browser controls notification permission.
- **Mobile friendly:** responsive Bootstrap layout and camera scanning on browsers that support `BarcodeDetector` (typically requires `localhost` or HTTPS). If camera QR scanning is unavailable, workers can enter the code printed below the QR.

PDFs are limited to 5 MB and saved in the local `uploads` folder. Back up that folder along with the MySQL database. Keep the folder private if exposing the app beyond a trusted local network.

On startup, the app adds the `email` column to an existing `users` table if it is missing. Existing users will have a blank email until you update their row in phpMyAdmin.

## Deployment note

Background desktop alerts work while the app is open and connected, including when its tab is hidden. Alerts after closing the browser require a push service and browser push subscriptions, which this local starter does not include. For public deployment, use HTTPS, a non-root database account, a private uploads folder, and a production session store.
