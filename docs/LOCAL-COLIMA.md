# Local Colima deployment

## Start and stop

```bash
colima start
docker compose up -d
docker compose ps
docker compose logs --tail=100 hermes-taskboard
```

Open `http://127.0.0.1:1900` in a browser.

The initial credentials are `admin / admin123`. Change the password immediately after the first login.

Stop the service with:

```bash
docker compose down
```

Task data is persisted in the repository's `data/` directory. The upstream `.gitignore` excludes it so credentials and runtime data are not committed.

## Hermes API prerequisite

Taskboard needs a Hermes API server. If it is not enabled yet, follow the official Hermes documentation and configure a strong random key in `~/.hermes/.env`:

```text
API_SERVER_ENABLED=true
API_SERVER_KEY=[REDACTED]
API_SERVER_HOST=0.0.0.0
API_SERVER_PORT=8642
```

Because Taskboard runs inside Colima, Hermes cannot bind only to `127.0.0.1`. When binding to `0.0.0.0`, always use a strong key and a host firewall so the agent API is not exposed to untrusted networks. Restart the gateway, then verify it from the host:

```bash
curl -H "Authorization: Bearer ***" http://127.0.0.1:8642/health/detailed
```

Use this URL in Taskboard:

```text
http://host.docker.internal:8642
```

Taskboard itself is published only on the host loopback address `127.0.0.1:1900`, not directly to the LAN.

## Version and rebuilds

Local image: `hermes-taskboard:local`

Inspect the image and container:

```bash
docker image inspect hermes-taskboard:local --format '{{.Id}}'
docker inspect hermes-taskboard --format '{{.Config.Image}} {{.State.Status}}'
```

After changing the source, scheduler dependencies, or UI, rebuild with:

```bash
docker compose up -d --build
```

## Local images and files

OSS is not required. Uploaded files are stored in `data/{username}/uploads/` and remain behind Taskboard authentication. When a task is dispatched, local images are sent through the Hermes Responses API as multimodal `input_image` content. Each inline image is limited to 5 MB. Aliyun OSS remains an optional remote-storage backend.

Non-image files remain Markdown links in task text; they are not presented as Hermes-native `input_file` parts.
