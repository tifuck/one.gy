// The installers and updater feeds must all be available before CI can skip a build.
'use strict';

const fs = require('node:fs');
const path = require('node:path');

const required = [
  'ONE.GY-Desktop-Setup.exe', 'ONE.GY-Desktop-Setup.exe.blockmap',
  'ONE.GY-Desktop-x86_64.AppImage', 'onegy-desktop_amd64.deb', 'onegy-desktop.x86_64.rpm',
  'latest.yml', 'latest-linux.yml', 'beta.yml', 'beta-linux.yml',
];

async function needsBuild(url, token) {
  const response = await fetch(url, { headers: { Authorization: `Bearer ${token}` } });
  if (response.status === 404) return true;
  if (!response.ok) throw new Error(`Release lookup failed: HTTP ${response.status}`);
  const release = await response.json();
  const uploaded = new Set(release.assets.filter((a) => a.state === 'uploaded' && a.size > 0).map((a) => a.name));
  return release.draft || required.some((name) => !uploaded.has(name));
}

if (require.main === module) {
  const dir = process.argv[2];
  if (dir) {
    for (const name of required) {
      const stat = fs.statSync(path.join(dir, name));
      if (!stat.isFile() || !stat.size) throw new Error(`Missing or empty asset: ${name}`);
    }
  } else {
    const { GITHUB_API_URL, GITHUB_REPOSITORY, TAG, GITHUB_TOKEN } = process.env;
    needsBuild(`${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/releases/tags/${TAG}`, GITHUB_TOKEN)
      .then((build) => fs.appendFileSync(process.env.GITHUB_OUTPUT, `build=${build}\n`));
  }
}

module.exports = { required, needsBuild };
