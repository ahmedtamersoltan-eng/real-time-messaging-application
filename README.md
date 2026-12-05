# Real-time Messaging Application

A real-time chat application built with Node.js, Express, and Socket.IO.

## Prerequisites

- Node.js 18.11 or newer (includes npm). Install the LTS version from
  [nodejs.org](https://nodejs.org/) if needed.
- Git

Verify Node.js and npm are available in a terminal:

```powershell
node --version
npm --version
```

## Get started

Clone the repository and move into its folder:

```powershell
git clone https://github.com/ahmedtamersoltan-eng/real-time-messaging-application.git
cd real-time-messaging-application
```

Install the exact dependency versions recorded in `package-lock.json`:

```powershell
npm ci
```

Start the app in development mode:

```powershell
npm run dev
```

Open [http://localhost:3000](http://localhost:3000). Stop the server with `Ctrl+C`.
To run it without development watch mode, use `npm start`.

## Database

The server initializes a local SQLite database at `data/chat.sqlite` when it
starts. Set `DATABASE_PATH` to use a different file. The database is created
automatically and is excluded from Git.

The initial schema contains:

- `users`: unique case-insensitive usernames and password hashes.
- `sessions`: hashed session-token keys and expiration times.
- `chat_groups` and `group_members`: group details and unique memberships.
- `messages`: private or group messages, each with a unique ID and exactly one
  destination.
- `delivery_status`: one status per message and recipient (`pending`, `sent`,
  or `delivered`).

Timestamps are stored as Unix milliseconds. The Express app exposes the open
database connection to route handlers as `req.app.locals.db`. Foreign-key
checks and SQLite write-ahead logging are enabled for the on-disk database.

## Build and checks

There is no separate compilation step currently; `npm run build` checks the server
JavaScript syntax. Run all available checks before sharing your changes:

```powershell
npm run check
```

The test command is set up with Node's built-in test runner. Add test files as the
project gains test coverage.

## Team workflow

- After pulling changes, run `npm ci` to install dependencies from the lockfile.
- If you add or update a dependency, use `npm install <package>` and commit both
  `package.json` and `package-lock.json`.
- Run `npm run check` before committing.
- Do not commit `node_modules`; it is excluded by `.gitignore`.
