# Setup

**pkmn.ai** runs on [Ubuntu](#ubuntu) **26.04 [LTS](https://wiki.ubuntu.com/Releases)** (OpenSSL
3.5+ & nginx 1.28+ for native `X25519MLKEM768` post-quantum origin TLS; OpenSSH 10.2+ for
`mlkem768x25519-sha256` SSH) with [nginx](#nginx) proxying to [Node](#node) behind
[Cloudflare](#cloudflare). This covers one-time server provisioning and OS maintenance; see
[ADMIN.md](ADMIN.md) for app ops and [DEVELOPMENT.md](DEVELOPMENT.md) / [TESTING.md](TESTING.md)
for local dev.

## Cloudflare

Configure `pkmn.ai` on [Cloudflare](https://dash.cloudflare.com/) using Cloudflare's nameservers and
set **SSL/TLS** to **Full (strict)** (see [certbot renewal troubleshooting](https://omicx.cc/posts/2020-08-04-enable-certbot-automatic-renewal-for-cloudflare-cdn/) if renewal fails). Verify browser -> Cloudflare PQ TLS (`nscurl --tls-diagnostics https://pkmn.ai` should negotiate `X25519MLKEM768`):

| Type | Name | Content | Proxy | TTL |
| --- | --- | --- | --- | --- |
| `A` | `*` / `pkmn.ai` / `www` | *`123.45.67.89`* | `Proxied` | `Auto` |

Cloudflare doesn't proxy SSH, so configure the origin IP in `~/.ssh/config` (avoid mapping `pkmn.ai`
in `/etc/hosts`, which bypasses Cloudflare's CDN for HTTP/HTTPS traffic too). On stock macOS clients,
prepend hybrid PQ `KexAlgorithms` at the very top of `~/.ssh/config` to override Apple's
`/etc/ssh/crypto.conf` (`^ecdh-sha2-nistp256`):

```ssh-config
KexAlgorithms ^mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com

Host pkmn.ai
  HostName 123.45.67.89
  User pkmn
  ForwardAgent no
```

## Ubuntu

As `root`, create `pkmn`, copy authorized SSH keys (prefer **RSA-4096** or **ECDSA P-384** over
256-bit ECC `ed25519`/P-256 until OpenSSH 10.6 `ssh-mldsa44-ed25519` is universal), enforce key-only
PQ SSH, and enable `ufw`:

```sh
adduser pkmn
usermod -a -G systemd-journal pkmn
mkdir -m 700 ~pkmn/.ssh
cp ~/.ssh/authorized_keys ~pkmn/.ssh/authorized_keys
printf 'KexAlgorithms ^mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com\n' > ~pkmn/.ssh/config
printf 'allow-git=all\n' > ~pkmn/.npmrc
chmod 600 ~pkmn/.ssh/authorized_keys ~pkmn/.ssh/config ~pkmn/.npmrc && chown -R pkmn:pkmn ~pkmn/.ssh ~pkmn/.npmrc
```

Regenerate SSH host keys as **RSA-4096** and **ECDSA P-384** (removing any legacy DSA or 256-bit ECC
`ed25519`/P-256 host keys, plus any cloud-init SSH drop-ins that re-enable password auth) and
install `/etc/ssh/sshd_config.d/10-pqc-hardening.conf` enforcing key-only auth and hybrid PQ key
exchange:

```sh
rm -f /etc/ssh/ssh_host_*_key* /etc/ssh/sshd_config.d/*cloud-init*.conf
ssh-keygen -t rsa -b 4096 -N "" -f /etc/ssh/ssh_host_rsa_key
ssh-keygen -t ecdsa -b 384 -N "" -f /etc/ssh/ssh_host_ecdsa_key
cat <<'EOF' > /etc/ssh/sshd_config.d/10-pqc-hardening.conf
PasswordAuthentication no
KbdInteractiveAuthentication no
PubkeyAuthentication yes
PermitRootLogin prohibit-password
AuthorizedKeysFile .ssh/authorized_keys
KexAlgorithms mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com
HostKey /etc/ssh/ssh_host_rsa_key
HostKey /etc/ssh/ssh_host_ecdsa_key
PubkeyAcceptedAlgorithms rsa-sha2-512,rsa-sha2-256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521
EOF
/usr/sbin/sshd -t && service ssh restart
ufw allow OpenSSH && ufw enable && ufw status
```

Install base packages and blacklist unused kernel socket modules (`sctp`, `dccp`, `rds`, `tipc`):

```sh
apt-get install -y git curl build-essential sqlite3 zstd
cat <<'EOF' > /etc/modprobe.d/arena-blacklist.conf
install sctp /bin/false
blacklist sctp
install dccp /bin/false
blacklist dccp
install rds /bin/false
blacklist rds
install tipc /bin/false
blacklist tipc
EOF
chmod 0644 /etc/modprobe.d/arena-blacklist.conf
modprobe -r sctp dccp rds tipc 2>/dev/null || true
```

Create the shell-less `tunnel` user for the Mac mini's bidirectional SSH tunnel
(`-L 127.0.0.1:1234:127.0.0.1:1234`, `-R 127.0.0.1:2222:127.0.0.1:22`; see
[`arena/SETUP.md`](../arena/SETUP.md)):

```sh
adduser --system --no-create-home --shell /usr/sbin/nologin tunnel
mkdir -p /etc/ssh/authorized_keys
touch /etc/ssh/authorized_keys/tunnel && chmod 644 /etc/ssh/authorized_keys/tunnel
cat <<'EOF' > /etc/ssh/sshd_config.d/arena-tunnel.conf
ClientAliveInterval 15
ClientAliveCountMax 3
KexAlgorithms mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com
PubkeyAcceptedAlgorithms rsa-sha2-512,rsa-sha2-256,ecdsa-sha2-nistp384,ecdsa-sha2-nistp521

Match User tunnel
    AuthorizedKeysFile /etc/ssh/authorized_keys/tunnel
    PasswordAuthentication no
    PubkeyAuthentication yes
    ForceCommand /bin/false
    AllowTcpForwarding yes
    PermitOpen 127.0.0.1:1234
    PermitListen 127.0.0.1:2222
    GatewayPorts no
    X11Forwarding no
    AllowAgentForwarding no
    PermitTTY no
EOF
/usr/sbin/sshd -t && service ssh reload
```

### Package & LTS Maintenance

```sh
# Regular updates
apt-get update && apt-get upgrade -y && apt-get dist-upgrade -y
apt --purge autoremove -y && apt-get autoclean && snap refresh && reboot

# Ubuntu LTS upgrade
cat /etc/lsb-release && apt install -y update-manager-core && do-release-upgrade -d && cat /etc/lsb-release
```

## Node

As `root`, install [`n`](https://github.com/tj/n) via [`n-install`](https://github.com/mklement0/n-install),
symlink into `/usr/bin`, and remove the aliases `n-install` adds to `~root/.bashrc`:

```sh
curl -sL https://git.io/n-install | N_PREFIX=/opt/n bash -s -- -y
for bin in node npm npx; do ln -s /opt/n/bin/$bin /usr/bin/$bin; done
vim ~/.bashrc
```

Periodic Node/`npm` updates:

```sh
N_PREFIX=/opt/n /opt/n/bin/n-update -y
N_PREFIX=/opt/n /opt/n/bin/n lts
N_PREFIX=/opt/n /opt/n/bin/n prune
N_PREFIX=/opt/n npm install -g npm@latest
service pkmn.ai-server restart
```

## Discord

In the [Discord Developer Portal](https://discord.com/developers/applications/689315793569447954/information)
(app `689315793569447954`, guild `689316505560809576`):

1. **General Information:** Set **Interactions Endpoint URL** to
   `https://pkmn.ai/discord/interactions` (after `pkmn.ai-server` is running).
2. **OAuth2:** Add redirect `https://pkmn.ai/auth/discord/callback`; set
   `DISCORD_CLIENT_ID=689315793569447954` and `DISCORD_CLIENT_SECRET` in `.env`.
3. **Bot:** Disable **Public Bot**; enable **Server Members Intent** and **Message Content Intent**;
   set `DISCORD_BOT_TOKEN` (plus `VGC_BOT_TOKEN`, `SMOGON_TOKEN`) in `.env`.
4. **Installation:** Disable **User Install** and set **Install Link** to `None`.
5. **Invite** with `Manage Roles`, `View Channels`, `Send Messages`, `Manage Messages`,
   `Read Message History`, `Create Events`, `Manage Events`, `Pin Messages` (`2269400858176512`):
   ```text
   https://discord.com/oauth2/authorize?client_id=689315793569447954&scope=bot+applications.commands&permissions=2269400858176512&guild_id=689316505560809576&disable_guild_select=true
   ```
6. **Roles:** In [Server Settings -> Roles](https://discord.com/channels/689316505560809576), place
   the `pkmn` role above all roles configured in `config/discord.yml` and `config/ladders.yml`.

## Authentication & Wiki

1. Create a [GitHub OAuth App](https://github.com/settings/developers) (personal or `pkmn` org):
   name `pkmn.ai`, homepage `https://pkmn.ai`, callback `https://pkmn.ai/auth/github/callback`,
   **Enable Device Flow** unchecked.
2. Put `GITHUB_CLIENT_ID`, `GITHUB_CLIENT_SECRET`, and 32-byte hex `SESSION_SECRET` / `ARENA_SECRET`
   (`openssl rand -hex 32`) in `/home/pkmn/ai/.env`.
3. Provision SQLite dir (as `root`) and clone `pkmn/wiki` with an **RSA-4096** write deploy key
   (`ssh-keygen -t rsa -b 4096 -N "" -C "pkmn.ai-wiki" -f ~/.ssh/id_rsa_wiki`, as `pkmn`):

```sh
install -d -o pkmn -g pkmn -m 0700 /var/lib/pkmn /var/lib/pkmn/keys
su - pkmn -c 'git clone git@github.com:pkmn/wiki.git /home/pkmn/ai/wiki'
# Generate an RSA-4096 write deploy key for `pkmn/teams` (`pkmn.ai-teams.service`) and register `.pub` on GitHub:
ssh-keygen -t rsa -b 4096 -N "" -C "pkmn.ai-teams" -f /var/lib/pkmn/keys/pkmn-teams-deploy
chown pkmn:pkmn /var/lib/pkmn/keys/pkmn-teams-deploy /var/lib/pkmn/keys/pkmn-teams-deploy.pub
```

## pkmn.ai

Clone `/home/pkmn/ai` as `pkmn`:

```sh
su - pkmn -c 'git clone https://github.com/pkmn/ai.git /home/pkmn/ai'
```

As `root`, grant `pkmn` scoped `sudo` in `/etc/sudoers.d/pkmn` (`visudo -f /etc/sudoers.d/pkmn`;
Ubuntu 26.04's `sudo-rs` rejects argument wildcards, so list each `service` action explicitly;
`pkmn.ai-server.service` runs with `NoNewPrivileges=yes` and `ProtectHome=read-only` so the web
process itself cannot invoke `sudo` or edit `config/*`):

```sudoers
pkmn ALL=(root) NOPASSWD: \
  /usr/sbin/nginx -t, \
  /usr/sbin/service nginx reload, \
  /usr/bin/systemctl daemon-reload, \
  /usr/sbin/service pkmn.ai-server start, \
  /usr/sbin/service pkmn.ai-server stop, \
  /usr/sbin/service pkmn.ai-server restart, \
  /usr/sbin/service pkmn.ai-server reload
```

*(If `pkmn.cc-links.service` is co-hosted on the same VPS, append its explicit `start`/`stop`/`restart`/`reload` entries as well.)*

Enable `systemd` units (`pkmn.ai-server.service`, `pkmn.ai-backup.{service,timer}`,
`pkmn.ai-pools.{service,timer}`, `pkmn.ai-teams.{service,timer}`) and run the initial deploy:

```sh
for f in /home/pkmn/ai/config/*.{service,timer}; do
  name=$(basename "$f")
  systemctl enable "$f"
  [[ $name == *.timer || $name == pkmn.ai-server.service ]] && systemctl start "$name"
done
su - pkmn -c 'cd /home/pkmn/ai && ./deploy restart'
```

### Logs & SQLite Backups

```sh
systemctl status pkmn.ai-server
systemctl list-timers 'pkmn.ai*'
systemctl daemon-reload && systemctl reset-failed
journalctl -fu pkmn.ai-server             # or: journalctl -xeu 'pkmn.ai*' / --vacuum-time=7d
```

`pkmn.ai-backup.timer` runs daily at `09:50 UTC` (randomized delay up to 120s), backing up
`/var/lib/pkmn/arena.sqlite` via SQLite `.backup`, validating `PRAGMA quick_check;` and
`zstd -q -t`, and writing `/var/lib/pkmn/backups/arena-<ts>.sqlite.zst` (30-day retention) ahead
of the Mac mini's `10:00 UTC` pull via `GET /api/arena/backup` ->
`/Volumes/Archive/db-backups/vps/` -> `gs://pkmn-arena/db-backups/vps/`. On-demand backup,
restore, and verification (`npm run verify -- backup` on an admin machine with `gcloud` access; pass `--serve` for a local baseline-backed Arena):

```sh
# Backup
systemctl start pkmn.ai-backup.service && ls -lh /var/lib/pkmn/backups/

# Restore (enable maintenance page and stop server first so WAL/SHM close cleanly)
touch /home/pkmn/ai/.maintenance
service pkmn.ai-server stop
zstd -d -f /var/lib/pkmn/backups/arena-YYYYMMDDTHHMMSSZ.sqlite.zst -o /var/lib/pkmn/arena.sqlite.restore
chown pkmn:pkmn /var/lib/pkmn/arena.sqlite.restore && chmod 0600 /var/lib/pkmn/arena.sqlite.restore
mv -f /var/lib/pkmn/arena.sqlite.restore /var/lib/pkmn/arena.sqlite
rm -f /var/lib/pkmn/arena.sqlite-wal /var/lib/pkmn/arena.sqlite-shm
service pkmn.ai-server start
rm -f /home/pkmn/ai/.maintenance
```

## nginx

Install `nginx`, grant `www-data` group access to `/home/pkmn/ai/{public,chat/logs}`, link
`config/nginx.conf`, and open HTTPS in `ufw`:

```sh
apt-get install -y nginx
usermod -a -G pkmn www-data
ln -s /home/pkmn/ai/config/nginx.conf /etc/nginx/sites-available/pkmn.ai
ln -s /etc/nginx/sites-{available,enabled}/pkmn.ai
ufw allow 'nginx Full' && ufw delete allow 'nginx HTTP' && ufw status
```

Bootstrap TLS via `certbot` with a **P-384** (`secp384r1`) leaf key (avoiding Certbot's default
P-256 curve; Let's Encrypt's Gen Y `YE*` -> `Root YE` -> `ISRG Root X2` chain above the leaf is
already P-384, and `--key-type rsa --rsa-key-size 3072` is an equivalent RSA stopgap until Let's
Encrypt ships production ML-DSA / Merkle Tree Certificates; *comment out SSL directives in
`nginx.conf` temporarily if needed*):

```sh
snap install --classic certbot && ln -s /snap/bin/certbot /usr/bin/certbot
certbot --nginx --key-type ecdsa --elliptic-curve secp384r1 -d pkmn.ai -d www.pkmn.ai && service nginx restart
```

Verify origin PQ TLS (`X25519MLKEM768`, provided by Ubuntu 26.04's OpenSSL 3.5+ / nginx 1.28+) and
P-384 leaf directly against the origin IP (from a host with OpenSSL 3.5+, e.g. Homebrew `openssl@3`):

```sh
echo | openssl s_client -connect <ORIGIN_IP>:443 -servername pkmn.ai -groups X25519MLKEM768 2>&1 \
  | grep -E 'Negotiated TLS1.3 group|Peer signature|Protocol|Cipher'
echo | openssl s_client -connect <ORIGIN_IP>:443 -servername pkmn.ai 2>/dev/null \
  | openssl x509 -noout -text | grep -E 'Public-Key:|NIST CURVE|Issuer:'
```

Check renewals (`snap.certbot.renew.timer`) and logs:

```sh
systemctl list-timers 'snap.certbot.renew*'
certbot renew --dry-run                   # manual: certbot renew && service nginx reload
journalctl -xeu nginx                     # access log: tail -f /var/log/nginx/access.log
```

Restore real client IPs from Cloudflare's `X-Forwarded-For` (required for per-IP rate limiting in
`config/nginx.conf`) by generating `/etc/nginx/conf.d/cloudflare.conf` (refresh periodically):

```sh
{
  curl -sL https://www.cloudflare.com/ips-v4 | sed 's/.*/set_real_ip_from &;/'
  curl -sL https://www.cloudflare.com/ips-v6 | sed 's/.*/set_real_ip_from &;/'
  echo 'real_ip_header X-Forwarded-For;'
} > /etc/nginx/conf.d/cloudflare.conf
nginx -t && service nginx reload
```
