# Kurulum

Hedef: repoyu hiç görmemiş biri bu sayfayı takip ederek temiz bir sunucuya kurabilsin. CI her push'ta tam olarak bunu yapıyor (`tests/ci/e2e.sh`).

## Gereksinimler

- Linux (Ubuntu 22.04+ / Debian 12+), **amd64 veya arm64**
- Docker Engine + Compose v2.24+ ([kurulum](https://docs.docker.com/engine/install/))
- Panel için bir alan adı (ör. `hangar.example.com`) ve DNS kaydı sunucuyu göstermeli
- RAM: Hangar ~0,2 GB + proje başına ~0,7 GB (boşta), ~0,9 GB (hafif yük). Disk: Supabase imajları ~6 GB.

## Hızlı kurulum

```bash
git clone https://github.com/boraoksuzoglu/hangar.git && cd hangar
sudo ./install.sh
```

Sihirbaz sorar:

| Soru               | Açıklama                                                                                                                                                      |
| ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Panel adresi       | `https://hangar.example.com`                                                                                                                                  |
| Proxy              | **caddy**: temiz sunucu, Hangar 80/443'ü kendisi açar, sertifikaları kendisi alır. **nginx**: sunucuda zaten nginx + certbot varsa (mevcut siteler bozulmaz). |
| Port aralığı       | Projelerin `127.0.0.1` üzerindeki gateway portları (varsayılan 54100-54999)                                                                                   |
| Proje adres soneki | Doluysa yeni projelere `<ad>.<sonek>` önerilir. Wildcard DNS (`*.example.com`) varsa DNS'e hiç dokunmadan çalışır.                                            |

Sonunda tek kullanımlık **kurulum bağlantısı** basılır (sonra görmek için `sudo ./hangar setup-link`). Bağlantıyı açıp ilk yönetici hesabını oluştur; şifreyi sen belirlersin.

Non-interaktif kurulum: cevapları ortam değişkeni olarak ver, ör.

```bash
sudo HANGAR_PANEL_URL=https://hangar.example.com HANGAR_PROXY_MODE=caddy HANGAR_YES=1 ./install.sh
```

## Günlük işler

```bash
sudo ./hangar status          # Hangar + bütün projeler
sudo ./hangar logs core       # ya da: agent, caddy
git pull && sudo ./hangar update
```

Proje silme, durdurma, ayarlar, yedekler, adresler, kullanıcılar ve MCP token'ları panelden.

## Proxy modları

### caddy (temiz sunucu)

- Caddy, Hangar'ın içinde container olarak 80/443'te çalışır; Let's Encrypt sertifikalarını kendisi alır ve yeniler.
- E-posta (opsiyonel): `HANGAR_CADDY_EMAIL`.
- Test/iç ağ: `HANGAR_CADDY_LOCAL_CERTS=true` (Caddy'nin kendi CA'sı; tarayıcı uyarı verir).

### nginx (sunucuda nginx zaten varsa)

- Hangar sadece `/etc/nginx/conf.d/hangar.conf` ekler; kendi vhost'larını `/opt/hangar/proxy/nginx/sites/` altına yazar.
- Sertifikaları `certbot certonly --webroot` ile alan küçük bir yardımcı systemd ile çalışır (`hangar-nginx-sync.path`). Her değişiklikte `nginx -t`; hata olursa dosya geri alınır, diğer siteler etkilenmez.
- Ayarlar: certbot webroot (varsayılan `/var/www/letsencrypt`), her vhost'a eklenecek ek include'lar (ör. Cloudflare real-IP snippet'i).
- nginx < 1.25.1 ve ≥ 1.25.1 farkı (`listen ... http2` / `http2 on;`) otomatik.
- Bilinmeyen adlar için Hangar bir `default_server` koyar (80'de 444, 443'te el sıkışması reddedilir; bir uygulamada "Tanımsız alan adlarını bu uygulamaya yönlendir" açıksa onun yerine o uygulama); sunucunun nginx'inde o portta zaten bir `default_server` varsa dokunmaz. Kapatmak için `HANGAR_NGINX_DEFAULT_SERVER=off`. Sonradan kendi `default_server`'ını eklersen `nginx -t` Hangar'ınkiyle çakışır; `sudo systemctl start hangar-nginx-sync` Hangar'ınkini kaldırır.

## Cloudflare arkasında

- **SSL "Full (strict)"** kullan: origin'de geçerli sertifika gerekir; iki mod da Let's Encrypt sertifikası alır (HTTP-01 doğrulaması Cloudflare'den geçer).
- Cloudflare'de "Always Use HTTPS" açıksa HTTP-01 doğrulaması sunucuya ulaşmaz. nginx modunda Hangar bu durumda nginx'in zaten kullandığı ve alan adını kapsayan geçerli bir sertifikayı kullanır (ör. `*.example.com` Cloudflare Origin sertifikası). Sertifika en az 14 gün geçerli olmalı ve anahtarıyla eşleşmeli.
- Kayıtlar **proxy'li (turuncu bulut)**. Firewall 80/443'ü sadece Cloudflare IP'lerine açıyorsa bu şart.
- Ücretsiz Cloudflare sertifikası **tek seviye** alt alan adını kapsar: `proje.example.com` olur, `proje.hangar.example.com` olmaz.
- Gerçek ziyaretçi IP'si: nginx modunda Cloudflare real-IP snippet'ini ek include olarak ver; caddy modunda `HANGAR_CADDY_TRUSTED_PROXIES` içine Cloudflare IP aralıklarını yaz.
- Wildcard DNS (`*.example.com`) varsa yeni projeler için DNS'e dokunmak gerekmez. Kendi ayrı kaydı olan adlar (`www`, `api`…) wildcard'ın dışında kalır; bunları `HANGAR_DOMAIN_BLOCKLIST` ile engelle.

### Cloudflare for SaaS

- Müşteri alan adları Cloudflare for SaaS'tan geliyorsa (fallback origin bu sunucuyu gösteren proxy'li bir kayıt, ör. uygulamanın alan adı) uygulamada Ayarlar → **Tanımsız alan adlarını bu uygulamaya yönlendir**'i aç (sunucu başına bir uygulama). Hangar'da müşteri adlarını tek tek tanımlamak gerekmez; uygulama `Host` başlığına bakar.
- SSL modu **Full**, Full (strict) değil: Cloudflare origin'e müşterinin alan adıyla bağlanır, origin ise uygulamanın ana alan adının sertifikasını gösterir.
- Bu ayar kapalıyken nginx modunda kayıtlı olmayan bir ad reddedilir (Cloudflare 525 gösterir).

## Güvenlik notları

- **Docker ufw'yi atlar.** Bu yüzden Hangar ve projeler bütün portları sadece `127.0.0.1`'e bağlar; dışarıdan sadece proxy (80/443) erişilir.
- Postgres ve postgres-meta dışarı açılmaz; proje adreslerinde `/pg`, `/mcp`, `/api/mcp` 404 döner.
- Studio'nun kendi girişi yok; Hangar oturumu olmadan Studio açılmaz (tek kullanımlık bilet + projeye özel çerez + her istekte kontrol).
- Docker erişimi sadece `agent` container'ında; panel/API (`core`) root olmayan kullanıcıyla ve Docker erişimi olmadan çalışır.
- `agent` her istekte `hangar.env`'deki `HANGAR_AGENT_TOKEN`'ı ister; token boşsa hiç başlamaz (kurulum bir token üretir).
- Secret'lar kurulumda sunucuda üretilir, `/opt/hangar/hangar.env` ve her projenin `.env` dosyası `600`.
- **Panel adresi `https://` olmalı.** `http://` yalnızca `localhost`, `127.0.0.1` ya da `[::1]` için kabul edilir; başka bir adreste hem kurulum hem core durur (girişler, oturum çerezleri ve sunucu katılma komutu şifresiz giderdi). Yine de istiyorsan `hangar.env`'e `HANGAR_ALLOW_INSECURE_PANEL=1` yaz.
- Panel sayfası `Content-Security-Policy` (yalnızca kendi adresi; tema betiği hash'iyle), `X-Frame-Options: DENY` ile, panel yanıtları https panelde `Strict-Transport-Security: max-age=31536000` ile gelir. Bunları core koyar, her proxy modunda aynıdır.
- **Kendini güncelleme** GitHub'daki Hangar reposuna güvenir: güncelleme kodu imza denetimi olmadan çekilir ve kurulur.
- **İstemci IP'si** (güvenilir IP ile 2 adımsız giriş, giriş deneme sınırı, işlem kaydı): `X-Real-IP` yalnızca Hangar'ın kendi proxy'sinden (`nginx`/`caddy` modu, bağlantı `127.0.0.1`/`::1`'den) gelince dikkate alınır. `HANGAR_PROXY_MODE=none` ile kendi proxy'nin (Traefik, kendi nginx'in…) arkasındaysan onun adresini `hangar.env`'e yaz: `HANGAR_TRUSTED_PROXIES=127.0.0.1` (virgülle ayrılmış IP ya da CIDR); o zaman `X-Forwarded-For`'daki, listede olmayan en sağdaki adres istemci sayılır. Yazmazsan bütün istekler proxy'nin adresinden gelmiş görünür (giriş sınırı herkes için ortak olur).

## Kaldırma

```bash
sudo ./hangar down
```

Projeler ve veriler `/opt/hangar/projects` altında kalır. Tamamen silmek için önce panelden projeleri sil (son yedek alınır), sonra `/opt/hangar` klasörünü ve (nginx modunda) `/etc/nginx/conf.d/hangar.conf` + `hangar-nginx-sync.*` systemd birimlerini kaldır.
