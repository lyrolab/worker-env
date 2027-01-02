# @lyrolab/worker-env

Private, isolated dev environments for coding agents. One idempotent command starts every service of a checkout on its own ports and browser origin, under a detached supervisor; another stops it.

One runtime dependency, the `pg` Postgres driver. Requires Node 22 or later on macOS or Linux, and `git` and Docker Compose for a [shared stack](#shared-stack).

## Commands

```sh
npm install --save-dev @lyrolab/worker-env
npx worker up       # install, start the env in the background, print its URLs
npx worker up --fakes   # the same with every paid service fake, on data of its own
npx worker status   # print the env of this checkout (--json for the runtime record)
npx worker down     # stop the env, wait for teardown and remove its data
npx worker down --keep   # stop the env; the next up resumes its data
npx worker down --fakes  # remove the fakes only; development stays as it is
npx worker verify -- pnpm test   # run a heavy command once a host-wide slot is free
```

The commands find `worker.config.mjs` in the current directory or its nearest parent; that directory is the checkout.

- `worker up` runs the `install` steps, starts a detached supervisor, waits until every service answers its health path, prints the URLs and exits 0. When the checkout already has a live env in the same [mode](#real-or-fake-services), it prints that env and exits 0 without installing. A failed install, setup step or service start exits 1 with the error and leaves no service running. It removes the data it created, and leaves [kept data](#kept-data) in place.
- `worker up` first starts the [shared stack](#shared-stack) when the config declares one, then [collects](#idle-stop-and-collection) envs whose supervisor died.
- `worker status` exits 0 when the env runs, 1 otherwise. It shows the time left before the env stops for idleness; `--json` adds it as `idleStopInMs` (`null` while connections are open). It also shows [kept data](#kept-data) (`kept`) and data that could not be removed (`leftover`), as ids by mode.
- `worker up --fakes` starts the env with fakes, or switches a live one to them; `worker up` switches it back. `--fakes --fresh` empties the data of the fakes first.
- `worker down` stops the env, removes the data of both modes and exits 0, also when none runs. It also stops services that a killed supervisor left running. It exits 1 when some data could not be removed, which then stays on record for the next `worker down`. It also exits 1 when an env started by version 2 or older may have left data, which the next `worker up` collects.
- `worker down --keep` stops the env and keeps its data.
- No command cuts a removal of data short. One that finds data being removed waits for it, 60 seconds at most, then exits 1 and says what it waited for. The removal goes on, and the same command run again completes the rest.
- When `.worker/runtime.json` is deleted while an env runs, `worker down` and `worker down --keep` still stop that env, after 5 seconds. So does `worker down --fakes` when it runs the fakes. `worker up`, and `worker down --fakes` when development runs and fakes are kept, exit 1 and say how to stop it.
- `worker down --fakes` removes the [fakes](#real-or-fake-services) only, running or kept, and exits 0, also when there are none. It never stops development or removes its data, even when a `worker up` runs at the same time. It exits 1 when some data could not be removed, when it has waited 60 seconds, which it then explains, and when version 2.1 or older started the development env that runs while fakes are kept, which it then leaves as they are. It cannot be combined with `--keep`.

Each checkout runs at most one env; separate checkouts (clones or worktrees) run side by side.

## How an env runs

- The env id is `<name>_worker_<12 hex>`, new on every start except when it resumes [kept data](#kept-data).
- The supervisor creates the configured [resources](#resources) on shared containers, then runs the `setup` steps, then starts the services. Teardown stops the services, then drops the resources.
- Every service gets an OS-assigned port on `127.0.0.1` and runs in a process group of its own. Any service exit, failed setup step, health timeout, `worker down` or [idle stop](#idle-stop-and-collection) stops every group.
- The service port the browser and agents use belongs to the supervisor, which relays every TCP connection, WebSockets included, to a private port the service listens on (`${port}`). Private ports are between 20000 and 23999, below those systems hand out to any program, and a pair of them is reserved for each service, so envs that start together never take each other's.
- A service with `browser: true` gets the origin `http://<host>:<port>`, where the host is `<name>-worker-<12 hex>.<name>.localhost` (`${host}`): the env id with `-` in place of `_`, then the name without any trailing `-`. It is a valid hostname, which identity providers such as Keycloak require in redirect URIs. Build redirect URIs, CORS origins and allowed hosts from `${<service>.origin}` or `${host}`, never from `${id}`, and write a pattern that matches them with `-worker-`. Databases, key prefixes and collections are named after `${id}`, with its `_`. Browsers resolve `*.localhost` to loopback and treat it as a secure context, so cookies and storage never mix with another env. Other services' origin is their loopback URL.
- State lives in `.worker/` at the checkout root, which ignores itself in git:
  - `runtime.json`: id, supervisor pid, `mode` (`development` or `fakes`), status (`starting`, `running`, `stopping`, `stopped`, `failed`), the error that stopped the env, `stoppedBy: "idle"` after an idle stop, `paidServices` (each one's `key` variable and `state`, `real` or `fake`, when the config names some), the idle timeout and `idleSince` (when the last connection closed, `null` while one is open), and each service's port, private port, URL, origin, pid and log.
  - `sets.json`: the data of each mode, from its creation until all of it is removed: id, ports, resources with their URLs and keys, and whether it is [kept](#kept-data); also the checkout it belongs to. Like `runtime.json`, it holds credentials, so only its owner can read it.
  - `hand-over.json`: the supervisor last asked to stop and keep its data.
  - `remove-fakes.json`: the supervisor asked to remove the fakes while it runs development, until it has answered.
  - `dev.lock`: the process that runs the env or removes its data. Only that process changes `sets.json`. The lock of a dead one is taken over by the next command, one at a time, which on Linux needs util-linux `flock(1)`.
  - `<service>.log`, `install.log`, `setup.log`, `supervisor.log`.

## Configuration

`worker.config.mjs` default-exports an object:

```js
export default {
  name: "my-app",
  install: ["pnpm install --frozen-lockfile --prefer-offline"],
  stack: { compose: "docker-compose.yml" },
  resources: {
    db: {
      type: "postgres",
      url: "postgres://postgres:postgres@localhost:5432",
    },
    cache: { type: "redis", url: "redis://localhost:6379" },
  },
  setup: [
    {
      command: "node_modules/.bin/prisma",
      args: ["migrate", "deploy"],
      cwd: "packages/api",
      env: { DATABASE_URL: "${db.url}" },
    },
  ],
  services: {
    api: {
      cwd: "packages/api",
      command: "node_modules/.bin/tsx",
      args: ["watch", "src/main.ts"],
      env: {
        PORT: "${port}",
        FRONTEND_URL: "${web.origin}",
        DATABASE_URL: "${db.url}",
        REDIS_URL: "${cache.url}",
        REDIS_PREFIX: "${cache.prefix}",
      },
      health: "/health",
    },
    web: {
      cwd: "packages/web",
      command: "node_modules/.bin/vite",
      args: ["--host", "127.0.0.1", "--port", "${port}", "--strictPort"],
      env: { VITE_API_URL: "${api.url}" },
      browser: true,
    },
  },
}
```

| Key              | Type             | Description                                                                                                                           |
| ---------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `name`           | string, required | Lowercase letters, digits and `-`, starting with a letter, at most 43 characters. Prefix of the env id and part of browser hostnames. |
| `install`        | step[]           | Run by `worker up` before starting, from the checkout root, logged to `.worker/install.log`. Skipped when the env already runs.       |
| `resources`      | object           | Resource name (lowercase letters, digits, `-`, distinct from service names) to [resource](#resources).                                |
| `stack`          | object           | The compose file of the [shared stack](#shared-stack).                                                                                |
| `paidServices`   | object           | Paid service name (lowercase letters, digits, `-`) to its key and its [fake](#real-or-fake-services).                                 |
| `setup`          | step[]           | Run by the supervisor in order once ports are assigned, before services start, logged to `.worker/setup.log`.                         |
| `services`       | object, required | Service name (lowercase letters, digits, `-`) to service. Services start together.                                                    |
| `startTimeoutMs` | integer          | Time every service has to answer its health path. Default `180000`.                                                                   |
| `idleTimeoutMs`  | integer          | Time without any open connection on the service ports after which the env stops. Default `1800000` (30 minutes).                      |

A step is either a string, run through `sh -c`, or an object:

| Key       | Type             | Description                                           |
| --------- | ---------------- | ----------------------------------------------------- |
| `command` | string, required | Executable, run without a shell.                      |
| `args`    | string[]         | Arguments.                                            |
| `cwd`     | string           | Directory relative to the checkout root. Default `.`. |
| `env`     | object           | Variables added to the inherited environment.         |

A service is a step object with three more keys:

| Key         | Type    | Description                                                                                   |
| ----------- | ------- | --------------------------------------------------------------------------------------------- |
| `health`    | string  | Path that answers below 500 once the service is ready. Default `/`.                           |
| `browser`   | boolean | Gives the service a `*.localhost` origin. Default `false`.                                    |
| `fakesOnly` | boolean | Starts the service only with `--fakes`. Its variables resolve in both modes. Default `false`. |

A service must listen on `127.0.0.1` at `${port}`, its private port; `${<service>.port}` is the supervisor's port in front of it. Start servers through their binary (`node_modules/.bin/vite`) rather than a package-manager script: pnpm runs scripts in a process group of its own, which teardown cannot reach.

### Interpolation

`command`, `args`, `cwd`, `env` values and `health` accept `${variable}`:

| Variable                | Value                                                        | Available in             |
| ----------------------- | ------------------------------------------------------------ | ------------------------ |
| `${id}`                 | Env id                                                       | setup, services          |
| `${name}`               | Config `name`                                                | setup, services          |
| `${host}`               | Browser host name, `<name>-worker-<12 hex>.<name>.localhost` | setup, services          |
| `${root}`               | Absolute checkout root                                       | install, setup, services |
| `${<resource>.<value>}` | A value of that [resource](#resources)                       | setup, services          |
| `${<service>.port}`     | That service's port, fronted by the supervisor               | setup, services          |
| `${<service>.url}`      | `http://127.0.0.1:<port>`                                    | setup, services          |
| `${<service>.origin}`   | Browser origin when `browser: true`, its URL otherwise       | setup, services          |
| `${port}`               | Private port the service itself listens on                   | services                 |
| `${url}`, `${origin}`   | `${<service>.url}` and `.origin` of the service itself       | services                 |

An unknown variable fails validation. Shell variables in string steps use the `$NAME` form.

### Resources

Each resource is a database or prefix of the env on a server every env of the host shares. The supervisor creates it before `setup` and drops it on teardown. A server that does not answer fails `worker up` with a message naming the resource; declare a [`stack`](#shared-stack) so `worker up` starts it. Postgres, Redis and Typesense are reached over the network, so the server may run in any Docker daemon, including another user's rootless one. Creation and teardown refuse any name outside the env id pattern, so databases and keys nobody created through worker-env stay untouched.

The owner of each resource is recorded as `{ host, supervisor, root, groups }`: host name, supervisor pid, checkout root and service process groups.

| `type`      | Keys                                     | Created on the shared server                                                                                                              | Owner record                    | Values            |
| ----------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------- | ----------------- |
| `postgres`  | `url` (required)                         | Database `<id>`; dropped `WITH (FORCE)`. Postgres 13 or later; the URL's user needs `CREATEDB`.                                           | Database comment                | `database`, `url` |
| `mongo`     | `container` (required), `url` (required) | Database `<id>` through `docker exec <container> timeout … mongosh`, which must connect without credentials and has 30 seconds to finish. | `_worker_owner` collection      | `database`, `url` |
| `redis`     | `url` (required)                         | Key prefix `<id>`; teardown deletes every key matching `<id>*`.                                                                           | Key `<id>:_worker_owner`        | `prefix`, `url`   |
| `typesense` | `url` (required), `apiKey` (required)    | Collection prefix `<id>_`; teardown deletes collections and aliases named `<id>_*` through the HTTP API.                                  | Collection `<id>__worker_owner` | `prefix`          |

- `url` of `postgres` and `mongo` is the server URL as services reach it; `${<resource>.url}` is that URL with the env's database as its path, keeping credentials and query. worker-env itself connects to the URL's database, or `postgres` when it has none.
- `url` of `redis` is `redis://[[user]:password@]host:port[/db]`; `${<resource>.url}` is that same URL.
- `container` of `mongo` is the name of its running container in the caller's Docker daemon.
- `url` of `typesense` is the API base URL, also used to check that Typesense answers before creating anything.
- `${<resource>.database}` is the env id; `${<resource>.prefix}` is `<id>` for Redis and `<id>_` for Typesense. Every key, queue and collection the app writes must start with its prefix, or it leaks across envs and survives teardown.

### Real or fake services

`paidServices` names each service that costs money, the variable that holds its key, and the values that replace it with a fake:

```js
paidServices: {
  images: {
    key: "IMAGES_API_KEY",
    fake: { IMAGES_API_KEY: "dummy", IMAGES_URL: "${fake-images.url}" },
  },
},
```

| Command             | Mode          | Paid services                                                     | Data                 |
| ------------------- | ------------- | ----------------------------------------------------------------- | -------------------- |
| `worker up`         | `development` | real when the environment holds a non-blank `key`, fake otherwise | the development data |
| `worker up --fakes` | `fakes`       | all fake                                                          | data of its own      |

`worker up` and `worker status` print one line per paid service: `real` or `fake`, and why.

- `fake` values are added to every setup step and service, over their own `env`. They accept the variables of `setup`, except those of a `fakesOnly` service: a missing key also needs the fake in development.
- The `key` variable of a fake service is empty unless `fake` gives it a value, so an app that reads its own `.env` file does not find a real key there. A service that refuses to boot without a key needs a dummy one in `fake`.
- Only the environment counts. When the key lives in a file, load it at the top of `worker.config.mjs` with `process.loadEnvFile(path)`; a real service then inherits it like any other variable.
- With `--fakes`, every `key` variable is emptied before the config loads, so install steps, compose, the supervisor, and variables the config copies from it never hold the key. To learn the names, the config first loads in a process of its own, with the real keys and its output discarded. `worker up` and the supervisor load it again, so `worker.config.mjs` must not write a key to disk or send it anywhere. A config that gives a `key` variable a value by itself is refused. A copy of the key that the caller exports under an undeclared name is not hidden.
- `--fakes` works without `paidServices` too: the env then runs on the data of the fakes, with its `fakesOnly` services.

#### Switching

A switch stops the services and starts them again on the other mode's data: another env id, hence other databases, key prefixes, ports and browser origins. Both modes' data stays in place. A command that finds a switch in progress waits for it, then starts the mode it was asked for. When the supervisor cannot record the data to keep, `worker up` exits 1 and the env keeps running as it was.

#### Kept data

The data of an env is kept from its first switch or `worker down --keep` on. Until then, any stop removes it.

| Event                                                                   | Kept data                                                                                                    |
| ----------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------ |
| Switch, `worker down --keep`                                            | both modes stay                                                                                              |
| Crash, signal, killed supervisor, reboot                                | both modes stay, as the services left them                                                                   |
| Failed start                                                            | both modes stay; data the failed start created is removed                                                    |
| [Idle stop](#idle-stop-and-collection)                                  | the mode that was running is removed, the other stays                                                        |
| `worker up --fakes --fresh`                                             | the fakes are removed, development stays                                                                     |
| `worker down --fakes`                                                   | the fakes are removed, development stays                                                                     |
| `worker down`                                                           | both modes are removed                                                                                       |
| The checkout is moved or deleted, or its `.worker/sets.json` is deleted | both modes are removed by the next `worker up` on this host of a checkout with the same resources and `name` |

Kept data that no env runs on has no time limit: it stays until `--fresh`, `worker down`, `worker down --fakes` or the deletion of the checkout removes it, or until its mode runs again and then goes idle. What a server loses on its own is not kept: Redis keys do not survive a restart of a Redis without persistence.

- A mode resumes with its id, ports and origins. When something else took a port meanwhile, the service gets another one, so its origin changes; `.worker/supervisor.log` says so, and data that holds the old origin needs `worker down` or `--fresh`.
- `setup` runs once, when the data is created. After a change to migrations or seeds, use `worker up --fakes --fresh` for the fakes, and run the step by hand or start over with `worker down` for the development data.
- A mode resumes only with the resources it was created with: same names, types, addresses and Redis database. Otherwise `worker up` exits 1 and changes nothing: run it with the config and variables the data was created with, or start over with `worker down`. A changed password does not prevent it. Removal uses the recorded resources, whatever the config or its variables say by then.
- Data that could not be removed, because its server did not answer, is never resumed. `worker down` and the next `worker up` of that mode try again, and exit 1 while it cannot be removed.
- Kept data belongs to the real path of its checkout. In a copy that includes `.worker`, every command but `verify` and `init` refuses it until the copy's `.worker/sets.json` is deleted.
- Moving a checkout makes its kept data unusable, and another checkout may collect it. To use it again, move the checkout back before any other checkout of the project runs `worker up`. To take it to the new path, export it with the tools of each server before the move, and import it into the env started there.

`worker status --json` tells a caller how to put the env back after using the fakes:

| Before `worker up --fakes`                    | To restore it         |
| --------------------------------------------- | --------------------- |
| `status: "running"`, `mode: "development"`    | `worker up`           |
| `status: "running"`, `mode: "fakes"`          | `worker up --fakes`   |
| `status: "stopped"`, ids by mode under `kept` | `worker down --keep`  |
| `status: "absent"`, `kept: {}`                | `worker down --fakes` |

While an env starts or stops, `status` is `starting` or `stopping`: read it again once it settles.

### Shared stack

```js
stack: { compose: "docker-compose.yml", project: "my-app", ref: "origin/main" }
```

| Key       | Default                              | Description                                                                                                |
| --------- | ------------------------------------ | ---------------------------------------------------------------------------------------------------------- |
| `compose` | required                             | Path of the compose file, relative to the checkout.                                                        |
| `project` | config `name`                        | Compose project name (lowercase letters, digits, `-`, `_`). Containers and volumes belong to this project. |
| `ref`     | `origin/main`, or the checkout in CI | Git ref that defines the stack. A ref under a remote is fetched first; a failed fetch uses the local copy. |

The stack belongs to no checkout. `worker up` keeps a clone of the remote that `ref` names in `<cache>/worker-env/stacks/<project>` (the cache directory of [`worker verify`](#heavy-command-slots)), checked out at `ref`, and runs compose there, so bind mounts never point into a worker checkout and a branch's compose edits reach the stack only once merged. The clone holds committed files only: a bind mount of an ignored file or build output finds nothing there. It is never deleted, since running containers may bind-mount its files; a directory there that is not a clone of its own of the same repository (a linked worktree, another remote) fails `worker up`.

Under a lock per user (`<project>.lock` beside it, a kernel lock that dies with its holder), every `worker up` whose checkout has no live env:

1. Fetches `ref` into the clone and checks it out. When the fetch fails, it keeps the last fetched copy.
2. Finds the services nobody serves. A service is up when every port it publishes accepts connections on the host, whichever Docker daemon or user runs it, and no container of it in the caller's daemon is unhealthy or still starting. A service that publishes no port (a one-shot that creates a bucket, a worker) starts with the services it depends on; one without dependencies is up when the caller's daemon runs it.
3. Starts them one at a time in the caller's daemon, dependencies first, with `docker compose -p <project> up --detach --no-recreate --no-deps`. It waits for each to be healthy (`--wait`), except a service without ports or health check that nothing needs healthy (a one-shot, a worker), which it waits on until it exits 0 (600 seconds at most) only when a dependent needs it to complete. A one-shot that already exited 0 in the caller's daemon counts as up. A service whose containers exist keeps their count, so running replicas are never removed. A dependency that another daemon serves is never started a second time. When the start fails because another user's daemon started the same services meanwhile, it carries on.
4. Names the running containers of the caller's daemon that were created from another definition than `ref`. It never recreates them: a recreated container loses what it keeps outside a volume, such as a Keycloak realm configured at runtime, for every env at once.

On a host where each user runs a rootless Docker daemon, a service's data lives in the daemon that runs it. On Linux, `worker up` reads which user listens on each served port from `/proc/net/tcp` and records it in `/var/tmp/worker-env/stacks/<project>/<uid>.json` (`WORKER_ENV_STACK_OWNERS_DIR` moves the `stacks` directory), a file of the caller's own in a directory every user of the host shares; the latest observation of a service wins. A record that cannot be written is reported. When a service is down, last ran in another user's daemon, and the caller's daemon has no container for it, `worker up` fails and names that user, rather than start an empty copy that would take the port. `WORKER_ENV_STACK_TAKEOVER=1` starts the copy anyway.

When the `CI` variable is set (and not `0` or `false`) and the config names no `ref`, `worker up` runs compose from the checkout itself: nothing is fetched or cloned.

worker-env never stops or removes stack containers, and never removes volumes.

## Idle stop and collection

The supervisor counts the connections open on every service port. Once none has been open for `idleTimeoutMs`, it stops the env and drops the resources of the mode that runs. [Kept data](#kept-data) of the other mode stays. An open browser tab keeps the env alive through its HMR WebSocket until the tab closes, and so does a service that keeps a connection open to another service's URL. `WORKER_ENV_IDLE_TIMEOUT_MS` overrides the timeout for the supervisor `worker up` starts.

Every `worker up` first collects envs whose supervisor died without tearing down (`kill -9`, reboot, deleted checkout), for the configured resources and the config `name`:

- An env id is collected when every owner recorded on its resources names this host and a supervisor that no longer runs. Envs of live supervisors and of other hosts stay, as does [kept data](#kept-data) that its checkout still names or whose `.worker/sets.json` cannot be read, as in the checkout of another user, and so does a resource without a readable owner record, whose supervisor may still be starting.
- The recorded process groups are stopped first, each only while its leader still runs from inside the recorded checkout. Services of this checkout's last env are stopped the same way when its supervisor is gone.
- Its resources are then dropped from every configured resource, under the same id pattern check as teardown, so databases and keys nobody created through worker-env are never touched.

## Heavy-command slots

```sh
worker verify [--wait SECONDS] -- COMMAND [ARG...]
```

Agents sharing a host run tests, typecheck, lint, builds, installs and `worker up` through `worker verify`, so only a few heavy commands load the host at once. It takes the first free slot of a host-wide pool, runs `COMMAND` and releases the slot when `COMMAND` exits. It needs no `worker.config.mjs` and works the same on macOS and Linux.

- `COMMAND` runs without a shell, in the current directory, with the arguments, environment and standard streams of `worker verify` unchanged. Run compound commands through `sh -c`.
- `--wait` is how long to wait for a slot, 300 seconds by default; `--wait 0` tries every slot once. When no slot frees up in time, `COMMAND` never starts and `worker verify` exits 75.
- Otherwise it exits with the status of `COMMAND`, 75 included, so use the output to tell a busy pool from a command that exited 75. A command that is not found exits 127; one killed by a signal exits 128 plus the signal number.
- SIGINT, SIGTERM and SIGHUP reach `COMMAND`, whether sent to the process group (Ctrl-C) or to `worker verify` alone; `worker verify` waits for `COMMAND` to exit, releases the slot and dies of the same signal.
- A slot is a kernel file lock held by `worker verify` itself, never by `COMMAND` or its descendants: processes `COMMAND` leaves running in the background hold no slot, and the kernel releases the slot when `worker verify` dies, even by SIGKILL. Killing `worker verify` alone with SIGKILL therefore lets `COMMAND` run on without a slot.
- Usage errors and unusable lock paths exit 2 without running `COMMAND`. There is no option to run without a slot.

| Variable                 | Default                                                                                                                           | Description                           |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------- |
| `WORKER_VERIFY_SLOTS`    | `3`                                                                                                                               | Size of the pool.                     |
| `WORKER_VERIFY_LOCK_DIR` | `$XDG_CACHE_HOME/worker-env/verify`, else `~/Library/Caches/worker-env/verify` on macOS and `~/.cache/worker-env/verify` on Linux | Absolute directory of the slot files. |

Every process using the same directory shares the pool. Slot files are `heavy-verification.lock`, `heavy-verification.1.lock`, `heavy-verification.2.lock`, …; never delete or replace them to clear contention, since a new file escapes the lock held on the old one. On macOS the lock is taken by `open(2)` with `O_EXLOCK`; on Linux, which has no such flag, by util-linux `flock(1)`, held in a session of its own and released when `worker verify` closes its stdin. Both are `flock(2)` locks, so `worker verify` and `flock heavy-verification.lock COMMAND` exclude each other on the same files.

## Agent setup

```sh
npx worker init           # write .claude/rules/worker-env.md
npx worker init --check   # exit 1 when that file differs from the installed version
```

`worker init` writes the agent rules shipped with the installed version to `.claude/rules/worker-env.md` at the checkout root, replacing the whole file; running it again changes nothing. The rules tell agents to prove changes with tests and typecheck first, try them with real paid services and run automated journeys with fakes, start an env only to see the UI, QA a flow end to end or reproduce runtime-only behavior, run and repair their env themselves, fix shared containers for everyone without ever stopping or removing them, and run a branch's own infrastructure in a compose project of their own until it merges. Commit the file and run `worker init --check` in CI so it follows package upgrades. Edits to the file fail the check; put project-specific rules elsewhere.

Claude Code loads `.claude/rules/` on its own. Add one line to the agent instructions every agent reads (`AGENTS.md`, or `CLAUDE.md` where no `AGENTS.md` exists):

```md
Before running the app, read and follow `.claude/rules/worker-env.md`.
```

Stop the env when a Claude Code session ends with a `SessionEnd` hook in `.claude/settings.json`:

```json
{
  "hooks": {
    "SessionEnd": [
      {
        "hooks": [
          {
            "type": "command",
            "command": "cd \"$CLAUDE_PROJECT_DIR\" && pnpm worker down"
          }
        ]
      }
    ]
  }
}
```

## Development

```sh
npm test   # node --test, against the fixture app in fixture/
```

Resource integration tests run against throwaway servers named by environment variables and are skipped when they are unset:

```sh
docker run -d --name test-postgres -p 5432:5432 -e POSTGRES_PASSWORD=postgres postgres:16
docker run -d --name test-mongo mongo:7
docker run -d --name test-redis -p 6379:6379 redis:7
docker run -d --name test-typesense -p 8108:8108 -e TYPESENSE_API_KEY=test-key -e TYPESENSE_DATA_DIR=/tmp typesense/typesense:27.1

WORKER_ENV_TEST_POSTGRES_URL=postgres://postgres:postgres@localhost:5432 WORKER_ENV_TEST_MONGO=test-mongo \
WORKER_ENV_TEST_REDIS_URL=redis://localhost:6379 WORKER_ENV_TEST_TYPESENSE_URL=http://localhost:8108 \
WORKER_ENV_TEST_TYPESENSE_API_KEY=test-key npm test
```

`WORKER_ENV_TEST_COMPOSE=1` also runs the shared stack tests and starts the fixture app as CI does, from a checkout whose remote cannot be cloned. They start and remove compose projects of their own.

Releases are published to npm by semantic-release from conventional commits on `main`.
