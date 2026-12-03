# 公网 IP + 自签名 HTTPS

公网入口：

```text
https://82.156.242.27/
```

浏览器第一次访问会提示证书不受信任，这是自签名证书的正常现象。证书包含：

```text
subjectAltName = IP:82.156.242.27
```

证书有效期：2026-12-02 至 2029-03-06。

## 架构

```text
浏览器 HTTPS 443
  → 82.156.242.27 hc-gateway Nginx（自签名证书）
  → 172.18.0.1:7502
  → FRPS / 加密隧道
  → macOS Frpc-Desktop
  → 127.0.0.1:1900
  → Colima hermes-taskboard
```

Hermes API `8642`没有通过FRP或Nginx公开。Taskboard仍从本机容器连接`host.docker.internal:8642`。

## 登录密码

默认`admin123`已经废止。随机强密码保存在macOS钥匙串：

```bash
security find-generic-password -a admin -s hermes-taskboard-public -w
```

不要把密码写入项目文件、FRP配置或VPS。

## 自签名证书

公开证书副本：

`deploy/nginx/82.156.242.27-selfsigned.crt`

SHA-256指纹：

```text
70:AC:09:C3:19:35:34:34:87:51:52:E7:C2:FE:21:E0:E8:CD:8C:CE:13:44:CE:C4:E2:39:80:AD:EE:55:E5:A2
```

私钥只存在VPS：

```text
/opt/haochu99/hc-gateway/certbot/conf/selfsigned-ip/privkey.pem
```

私钥绝不回传或提交。

若想消除浏览器警告，可在自己的设备中信任公开证书。不要在公共／不受控设备安装该信任。

## VPS配置

Nginx模板：

`deploy/nginx/hermes-taskboard-ip-https.conf`

实际部署：

```text
/opt/haochu99/hc-gateway/conf.d/hermes-taskboard-ip-https.conf
```

FRP端口7502只允许`hc-gateway`所在的`172.18.0.0/16`访问，其他来源被拒绝。持久规则：

```text
/etc/systemd/system/hermes-taskboard-frp-firewall.service
```

模板：

`deploy/systemd/hermes-taskboard-frp-firewall.service`

## Frpc-Desktop

代理：

```text
name: hermes-taskboard
local: 127.0.0.1:1900
remote: 7502
encryption: true
```

已启用：

- 登录时启动；
- 静默启动；
- 启动后自动连接。

模板：`deploy/frpc/hermes-taskboard.toml.example`

## 已验证

- HTTPS首页HTTP/2 200；
- 证书IP SAN正确；
- 登录Cookie包含`HttpOnly; Secure; SameSite=Lax`；
- 默认密码登录失败；
- 强密码登录成功；
- 本地图片通过公网HTTPS上传和下载一致；
- 公网任务执行返回`IP_HTTPS_E2E_OK`并进入完成态；
- 临时验收任务已删除；
- 公网直连7502超时；
- 公网直连8642超时；
- Nginx容器仍可访问7502；
- 防火墙systemd服务为`enabled + active`。
