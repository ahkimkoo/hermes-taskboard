# Hermes Taskboard 公网 HTTPS

> 当前实际部署使用公网IP加自签名证书，详见`docs/IP-SELF-SIGNED-HTTPS.md`。本文件保留域名加Let's Encrypt的替代方案。

## 架构

```text
浏览器
  → HTTPS 443: taskboard.haochu99.com
  → 82.156.242.27 上的 hc-gateway Nginx
  → VPS 本机 FRPS TCP 7502（仅允许 haochu Docker 网段访问）
  → FRP TLS 控制/加密数据通道
  → macOS Frpc-Desktop
  → 127.0.0.1:1900
  → Colima 中的 hermes-taskboard
```

不要直接把本机 Hermes API `8642` 映射到公网。公网只开放有登录页的 Taskboard；Taskboard在本机通过`host.docker.internal:8642`访问Hermes API。

## Frpc-Desktop

代理参数见：

`deploy/frpc/hermes-taskboard.toml.example`

客户端配置数据库位于：

`~/Library/Application Support/Frpc-Desktop/db/frpc-desktop.sqlite3`

正式操作优先使用Frpc-Desktop界面。若必须迁移配置，应先退出应用并备份数据库，避免运行时内存状态覆盖数据库。

## VPS Nginx

站点配置模板：

`deploy/nginx/taskboard.haochu99.com.conf`

VPS实际路径：

`/opt/haochu99/hc-gateway/conf.d/taskboard.haochu99.com.conf`

证书使用Certbot webroot：

```bash
docker run --rm \
  -v /opt/haochu99/hc-gateway/certbot/www:/var/www/certbot \
  -v /opt/haochu99/hc-gateway/certbot/conf:/etc/letsencrypt \
  certbot/certbot:latest certonly --webroot -w /var/www/certbot \
  -d taskboard.haochu99.com
```

域名必须先在公共DNS中添加：

```text
A  taskboard.haochu99.com  →  82.156.242.27
```

## 防火墙边界

FRPS的7502是明文HTTP的隧道出口，不应直接暴露给公网。VPS规则要求：

```text
允许 172.18.0.0/16 → TCP 7502
拒绝 其他来源 → TCP 7502
```

对应的持久化systemd模板：

`deploy/systemd/hermes-taskboard-frp-firewall.service`

Nginx容器通过`172.18.0.1:7502`访问；公网只能通过443。

## 验证

```bash
curl -I https://taskboard.haochu99.com/
curl -I http://taskboard.haochu99.com/
```

预期：

- HTTP返回301到HTTPS；
- HTTPS证书域名匹配；
- 首页跳转登录页；
- 登录、新建任务、本地文件上传、SSE实时输出正常；
- `http://82.156.242.27:7502/`公网超时或拒绝；
- `8642`不对公网开放。
