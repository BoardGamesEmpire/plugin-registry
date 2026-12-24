# Board Games Empire plugin registry

This repository holds the **official plugin registry** for
[Board Games Empire](https://github.com/BoardGamesEmpire/backend), a
self-hosted server for board game and video game collections.

- [What the plugin registry is](#what-the-plugin-registry-is)
- [Add your plugin](#add-your-plugin)
- [What the automatic check does](#what-the-automatic-check-does)
- [Release channels](#release-channels)
- [How a maintainer reviews a pull request](#how-a-maintainer-reviews-a-pull-request)
- [Official entries](#official-entries)
- [For maintainers](#for-maintainers)

## What the plugin registry is

The plugin registry is a list of plugins that a server admin can browse and
install from.

- It is a **convenience, never a gate**. A server admin can install any plugin
  by link or by upload, without this list.
- Being listed is **not a security guarantee**. A maintainer reviews each pull
  request, but a plugin runs code on the server. A server admin must still
  decide whether to trust it.
- This repository holds no plugin code. Each entry links to a **plugin
  artifact** that the plugin author hosts.

A server reads one file from here: `registry/index.json`. It is built from
`registry/manifest.json` and the entry files in `registry/plugins/`.

## Add your plugin

### Before you start

You need:

- Git and Node.js 26.
- A plugin artifact: the `.tgz` file that `bge-plugin build` writes.
- A public `https` address for that file, such as a GitHub release download.

`bge-plugin` is not published to npm yet. Run it from a copy of the backend,
as the
[plugin author CLI guide](https://github.com/BoardGamesEmpire/backend/blob/master/libs/plugin/toolkit/README.md)
explains.

`bge-plugin build` also writes a `.tgz.sha256` file. The long value at the
start of that file is the checksum your entry needs.

### Steps

1. Upload your plugin artifact to its public address. Do not change the file
   after that. A new build gets a new version and a new address.
2. Fork this repository.
3. Add one file, `registry/plugins/<your-slug>.json`.
4. Run `npm run index`. This rebuilds `registry/index.json`. You do not need
   to install anything first.
5. Commit both files.
6. Open a pull request against the `master` branch.

If your pull request later has a conflict in `registry/index.json`, take the
newest `master` and run `npm run index` again.

### Example entry

This example is for a plugin whose slug is `data-gateway-example-games`. Its
file is `registry/plugins/data-gateway-example-games.json`.

```json
{
  "slug": "data-gateway-example-games",
  "displayName": { "en": "Example Games" },
  "description": { "en": "Searches Example Games and imports its games into the game catalog." },
  "author": {
    "name": "Alex Example",
    "githubHandle": "alex-example",
    "securityContact": "security@example.com"
  },
  "category": "data-gateway",
  "sourceUrl": "https://github.com/alex-example/data-gateway-example-games",
  "homepageUrl": "https://example.com/data-gateway-example-games",
  "licenseSpdx": "MIT",
  "manifestUrl": "https://raw.githubusercontent.com/alex-example/data-gateway-example-games/main/manifest.json",
  "releases": {
    "stable": {
      "version": "1.2.0",
      "tarballUrl": "https://github.com/alex-example/data-gateway-example-games/releases/download/v1.2.0/data-gateway-example-games-1.2.0.tgz",
      "sha256": "0000000000000000000000000000000000000000000000000000000000000000"
    }
  }
}
```

Replace every value with your own. The checksum above is only a placeholder.

### Every field

Required fields:

- `slug`: your plugin's short name. It must be the same as the slug in your
  plugin manifest, and the same as the file name without `.json`. It has 3 to
  64 characters: lowercase letters, numbers and hyphens. It starts with a
  letter. A few names are reserved, such as `installed` and `updated`.
- `displayName`: the name people see. Write plain text, or one text for each
  language, such as `{ "en": "Example", "de": "Beispiel" }`. Include `en`.
- `description`: what the plugin does. Plain text or one text for each
  language, like `displayName`.
- `author.name`: who writes the plugin.
- `category`: the same category as in your plugin manifest. One of:
  - `analytics-sink`
  - `backup-sink`
  - `calendar-sync`
  - `data-gateway`
  - `event-hook`
  - `feedback-sink`
  - `media-integration`
  - `notification-channel`
  - `observability`
  - `recommendation-engine`
  - `storage-driver`
- `releases`: your releases. The keys are release channels: `stable`, `beta`
  or `dev`. Each release has:
  - `version`: a version like `1.2.0` or `1.3.0-beta.1`. No `v` in front, and
    no `+` part at the end. It must be the same as the version in your plugin
    manifest.
  - `tarballUrl`: the `https` address of the plugin artifact.
  - `sha256`: the checksum of that file, 64 characters.

Optional fields:

- `author.githubHandle`: your GitHub user name. It helps the maintainer check
  who you are.
- `author.securityContact`: where to report a security problem.
- `sourceUrl`: where your source code is.
- `homepageUrl`: your plugin's web page.
- `licenseSpdx`: your plugin's license, as an
  [SPDX identifier](https://spdx.org/licenses/).
- `manifestUrl`: a link to your plugin manifest.
- `deprecated`: `true` when you no longer recommend the plugin. A server shows
  this, and a server admin can still install it.
- `official`: only for [official entries](#official-entries). Leave it out.

Maintainers may add `addedToRegistry`, `lastReviewedAt` and `reviewedBy` at
the top of an entry. Do not add them to your own submission.

No other field is allowed, so that a typing mistake does not go unnoticed.

## What the automatic check does

Every pull request runs a check named `check`. It also runs **once a week** on
every release, to notice a plugin artifact that was removed or replaced.

The check refuses:

- A file in `registry/plugins/` that is not a `.json` file with one object, or
  that is a symbolic link.
- A `registry/index.json` that does not match the entry files.
- An entry file larger than 64 KiB, or an index larger than 8 MiB. A server
  cannot read a very large index.
- Anything a server would skip or refuse to read.
- A field that is not listed above.
- A link that is not `https`, or that holds a user name or password.
- A reserved slug, or a file name that is not the slug.
- An official entry with no release, or with a release that is not a
  BoardGamesEmpire release download.
- A plugin artifact that:
  - cannot be downloaded,
  - does not match its checksum,
  - fails `bge-plugin validate`, or
  - has another slug or version than the entry says.

The check also gives **warnings**. A warning does not make the check fail, but
a maintainer reads it. It warns about:

- A prerelease version on the `stable` release channel.
- Anything `bge-plugin validate` warns about in a plugin artifact. For example,
  a file it could not read, or an import whose name is only known while the
  plugin runs.

For each entry and each release, it lists the first 20 problems, then says how
many more there are.

The check never runs your plugin's code.

A passing check does not mean that every server accepts the plugin. For
example, only a server can check the permissions your plugin requests against
its own list of permissions.

### Rules for the download

- The address, and every address it redirects to, uses `https`.
- There are at most 5 redirects.
- The download finishes within 5 minutes.
- The file is at most 100 MiB.
- The file is sent as it is, without a `Content-Encoding` header.

### The `bgeCompat` range

Your plugin manifest's `bgeCompat` range says which Board Games Empire versions
your plugin works with. The check compares it with the version of the backend
it uses. That version is `0.0.0` until the first release.

A range that leaves out `0.0.0`, such as `>=0.1.0`, fails with
`BGE_COMPAT_UNSATISFIED`. A server refuses the plugin for the same reason.

### Run the check on your computer

The check uses the server's own code, so you need a copy of the backend. Run
these commands in your copy of this repository:

```sh
git clone https://github.com/BoardGamesEmpire/backend.git backend
git -C backend checkout "$(cat backend-commit)"
cd backend
npm ci
NX_NO_CLOUD=true npm run nx -- build plugin-toolkit
cd ..
npm run index -- --check
npm run check
```

- `npm run check` downloads the releases that differ from `origin/master`. If
  `backend-commit` differs too, it downloads every release.
- In a fork, `origin/master` may be old. Add `-- --base <git ref>` to compare
  with another branch.
- `npm run check -- --all` downloads every release.
- To use a backend copy in another folder, set `BGE_BACKEND_DIR` to its path.
- `npm test` tests the checker itself. It needs the backend copy too.

## Release channels

Each release is on one of three release channels:

- `stable`: ready for everyday use.
- `beta`: ready to try, and may still have problems.
- `dev`: work in progress.

A server offers only `stable` releases at first. A server admin can switch
`beta` and `dev` on or off.

A server uses the **release channel**, not the version, to decide what to offer. So a
prerelease such as `1.3.0-beta.1` on `stable` is offered to every server. That
is why the check warns about it. Move it to `beta`, unless you mean it.

## How a maintainer reviews a pull request

The maintainer checks that:

- [ ] The source repository exists and matches the description.
- [ ] The category in the entry suits the plugin. The check compares it with the
      plugin manifest's.
- [ ] The author's identity can be checked, for example through their GitHub
      account.
- [ ] The plugin manifest is valid. The check does this.
- [ ] The code **inside the plugin artifact** is not hidden or obfuscated, has
      no hidden `eval`, and does not send data somewhere it should not. Read the
      artifact itself: it is what servers install, and it may differ from the
      source repository.
- [ ] You have read every warning the check gave.
- [ ] The submission does not set `addedToRegistry`, `lastReviewedAt` or
      `reviewedBy`. The check cannot tell who wrote them.
- [ ] The pull request changes only entry files and `registry/index.json`. A
      submission never changes `backend-commit`, `scripts/`, `.github/`,
      `package.json` or `.gitattributes`.

Check the last point first. The automatic check runs the files of the pull
request, so a changed checker can pass anything.

## Official entries

An **official plugin** is one the Board Games Empire project releases itself.
Only its entry may set `"official": true`.

- An official entry has at least one release.
- Every release of an official entry is a download from a release in a
  BoardGamesEmpire repository, such as
  `https://github.com/BoardGamesEmpire/<repository>/releases/download/<tag>/<file>`.
- Its slug is `<category>-<upstream or name>`, with the category spelled as in
  `category`. For example: `data-gateway-boardgamegeek`.

The slug pattern is for official entries only. The check does not enforce it,
so the reviewer does. Other plugins keep their own names.

## For maintainers

### Move the backend commit

`backend-commit` holds the backend commit the check uses. Move it when the
server's rules change, in a pull request of its own.

Its check downloads every release and checks it against the new commit. A
release merged after that check ran is checked by the run on `master`, so
update the pull request from `master` before you merge it.

1. Pick a commit on the backend's `master` branch.
2. Build that commit in your backend copy. Replace `<SHA>` with its 40
   characters:

   ```sh
   git -C backend fetch origin
   git -C backend checkout <SHA>
   cd backend
   npm ci
   NX_NO_CLOUD=true npm run nx -- build plugin-toolkit
   cd ..
   ```

3. Put the SHA in `backend-commit`, on one line.
4. Run `npm run check`.
5. Open a pull request. The check refuses a commit that is not on `master`,
   including a commit from a fork.

### The weekly run

GitHub switches off a scheduled workflow after 60 days with no activity in the
repository. To switch it on again:

1. Open the **Actions** tab of this repository.
2. Choose the **check** workflow.
3. Select **Enable workflow**.
