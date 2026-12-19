# Backups to the NAS: the backup folder

Ledger writes its backups to **/backup**, a folder on your NAS that the
Proxmox host mounts and passes into the container. The container itself
never talks to the NAS and needs no special rights: to Ledger, /backup is
just a folder.

```
NAS (NFS export)  ──NFS──▶  Proxmox host  ──bind mount──▶  container
  backups/ledger             /mnt/pve/nas/backups/ledger      /backup
```

Each backup is a folder named with its date and time, e.g.
`ledger-2026-12-19_02-30-00-0600/`, holding `ledger.dump` (the whole
database, which is what a restore uses), CSV copies of the General Ledger
and of each module's data, and the files modules keep. Beside it,
`settings-…/settings.json` keeps the organization's settings. Other
organizations' books go in a folder of their own inside it.

## What you need

- A NAS that shares a folder over NFS (TrueNAS, Synology, QNAP, Unraid, a
  Linux server).
- The Proxmox host's root shell, and this repository's
  `deploy/pve-template.sh` on it (see the README's installation section).
- The container's ID (`<ctid>` below): the number Proxmox shows beside it.

## 1. On the NAS: a folder for backups

Do this once for all your servers.

1. Make a dataset or folder for backups, e.g. `tank/backups` (TrueNAS:
   **Datasets → Add Dataset**).
2. Share it over NFS (TrueNAS: **Shares → NFS → Add**, path
   `/mnt/tank/backups`).
3. Limit the share to the Proxmox host's IP address (TrueNAS: **Hosts** or
   **Networks** in the share's settings). Only the host mounts it; the
   containers never do.
4. Decide who owns the files. Either:
   - **Mapall** (simplest): set the share's **Mapall User/Group** to a NAS
     user that owns the dataset (TrueNAS: the share's **Advanced Options**).
     Every file written through the share then belongs to that user,
     whatever uid the container uses, and step 3 below needs no `chown`.
   - or leave it off and give each server's folder to its uid (step 3).
5. Recommended: a periodic snapshot task on the dataset (TrueNAS: **Data
   Protection → Periodic Snapshot Tasks**), so a backup deleted by mistake,
   or by a compromised server, can still be got back.

## 2. On the Proxmox host: mount the NAS

Do this once for all your servers.

1. **Datacenter → Storage → Add → NFS.**
2. ID: `nas` (the rest of this guide assumes `nas`), Server: the NAS's
   address, Export: pick `/mnt/tank/backups` from the list. Content: any
   (e.g. *VZDump backup file*; Proxmox needs one ticked, and you then also
   get a place for Proxmox's own container backups).
3. **Add.** The host now has it at `/mnt/pve/nas`. Check:
   ```sh
   ls /mnt/pve/nas
   ```

## 3. On the Proxmox host: a folder for Ledger

```sh
mkdir -p /mnt/pve/nas/ledger
```

Unless the NAS share uses **Mapall** (step 1), give the folder to Ledger's
user. In the container it is `ledger` (uid 990); in an unprivileged
container (the default) that is uid 100990 on the host:

```sh
chown 100990:100990 /mnt/pve/nas/ledger
chmod 750 /mnt/pve/nas/ledger
```

If `chown` says *Operation not permitted*, the share squashes root (normal
and safer): set the owner on the NAS instead, or use Mapall.

## 4. Pass the folder into the container

```sh
sh pve-template.sh backup <ctid> /mnt/pve/nas/ledger
pct reboot <ctid>
```

This adds a mount point (`mpN: /mnt/pve/nas/ledger,mp=/backup`) to the
container's settings; you can see it under the container's **Resources** in
the Proxmox web page. It also checks that Ledger's user can write there and,
if not, says what to change. Doing it by hand instead is the same thing:

```sh
pct set <ctid> -mp1 /mnt/pve/nas/ledger,mp=/backup    # any free mpN
```

Mount points like this are left out of Proxmox's own backups of the
container (vzdump), so the NAS isn't copied into itself.

## 5. Check it

```sh
pct exec <ctid> -- findmnt /backup
pct exec <ctid> -- runuser -u ledger -- sh -c 'touch /backup/.test && rm /backup/.test' && echo writable
```

Then in Ledger: **Settings → Backups** now shows a **Backup folder** card
(the NFS export settings are hidden while it is there). Press **Test**, then
**Back up now**, and check the new folder on the NAS:

```sh
ls /mnt/pve/nas/ledger
```

## How it behaves

- While /backup is mounted, backups are **on** and go there, on the
  schedule set under **Settings → Backups**, and before every update. The
  NFS export settings are not used (they come back if the mount is
  removed).
- **Folder inside it** (default `ledger-backups`) and **Keep for (days)**
  still apply; older backups are removed after each run.
- The backup is written to a hidden `.…tmp` folder and renamed when
  complete, so a half-written backup never looks like a good one.

- **/backup must be a mount.** An empty `/backup` folder on the container's
  own disk is ignored, so a missing mount never fills the container with
  "backups" that would be lost with it.
- **The NAS is off or unreachable:** the backup fails and says so (it never
  falls back to writing somewhere else). It works again on its own once the
  NAS is back; if the folder stays empty, `pct reboot <ctid>`.

## Restore

**Settings → Backups → Restore** lists the backups in the folder: choose
one and confirm. It takes the database (`ledger.dump`) and the files modules
keep; users, sign-ins and settings stay as they are. A settings backup
(`settings-…`) can be restored on its own from the same card.

On a new container: create it from the template, run step 4 with the same
folder, start it, and restore from the list.

By hand, from any machine with PostgreSQL's tools:
`pg_restore --list ledger.dump` shows what a backup holds.

## Troubleshooting

| What you see | Why, and what to do |
|---|---|
| *Permission denied* | Ledger's user (uid 100990 on the host) can't write the folder: step 3, or Mapall on the NAS. |
| `findmnt /backup` prints nothing | The mount point is missing or the container wasn't restarted: `pct config <ctid> \| grep /backup`, then `pct reboot <ctid>`. |
| The container won't start after adding it | The host folder doesn't exist (the NAS wasn't mounted when it started): check `ls /mnt/pve/nas` on the host. |
| *Read-only file system* | The mount point has `ro=1`: `pct set <ctid> -mpN /mnt/pve/nas/ledger,mp=/backup` without it. |
| *Stale file handle* | The NAS share was recreated: on the host, disable and enable the `nas` storage (or reboot the host), then `pct reboot <ctid>`. |

## Moving or removing it

```sh
pct config <ctid> | grep mp=/backup     # which mpN it is
pct set <ctid> -delete mpN
pct reboot <ctid>
```

Then run step 4 again with the new folder. The backups already on the NAS
stay where they are.
