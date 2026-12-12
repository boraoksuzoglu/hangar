# Hangar

Kendi sunucunda, supabase.com'daki gibi **birden çok Supabase projesi**: tek panel, her projeye kendi adresi, her gece şifreli yedek ve AI agent'lar için bütün projeleri yöneten tek bir MCP bağlantısı.

- Supabase'in **resmi imajları, değiştirilmeden** kullanılır. Her proje ayrı ve izole bir kurulumdur (kendi Postgres'i ve servisleri).
- Panel, proje oluşturucu (provisioner) ve MCP bu repodaki kodla gelir.
- Herhangi bir Linux + Docker sunucusuna kurulur (amd64 ve arm64).

> Durum: panel (çoklu kullanıcı, 2 adımlı giriş), Supabase projeleri (Studio, kendi adresleri, gece şifreli yedek + geri yükleme, **panelden sürüm güncellemesi**), **uygulamalar** (Git reposundan statik site, Next.js, Node/Express ya da Dockerfile; GitHub'a push'ta otomatik deploy, kesintisiz geçiş, geri dönüş), **tek tıkla servisler** (Postgres, MongoDB, Redis) ve **hazır uygulamalar** (Umami, Uptime Kuma, Plausible), **geri dönüş tatbikatı** ve felaket kurtarma ([docs/DISASTER-RECOVERY.md](docs/DISASTER-RECOVERY.md)), sunucu izleme + bildirimler (Telegram, e-posta, Discord, Slack, ntfy, webhook; 5xx ve log hata alarmı, pazartesi sabahı haftalık sağlık raporu), işlem kaydı, ve hepsini yöneten tek MCP.

## Kaynak ihtiyacı (ölçülen)

Ölçüm: 8 çekirdekli bir ARM64 sunucu, Supabase sürüm seti [supabase-versions.yaml](supabase-versions.yaml).

| Durum                                            | Proje başına RAM |
| ------------------------------------------------ | ---------------- |
| Boşta (7 temel servis)                           | ~0,72 GB         |
| Hafif yük (20 eşzamanlı istemci, ~1000 istek/sn) | ~0,9 GB          |
| + Studio açıkken                                 | +0,25 GB         |
| + Edge Functions (opsiyonel)                     | +0,04–0,13 GB    |
| + imgproxy (opsiyonel)                           | +0,02 GB         |

Kabaca: **boş RAM'in her 1 GB'ı ≈ 1 proje** (biraz pay bırakarak). Disk: imajlar bir kez ~6 GB, her proje boşken ~70 MB.

## Kurulum

Linux (amd64/arm64) + Docker Compose 2.24+:

```bash
git clone https://github.com/boraoksuzoglu/hangar.git && cd hangar
sudo ./install.sh
```

Temiz sunucuda Hangar kendi Caddy'siyle 80/443'ü açar ve sertifikaları kendisi alır; sunucuda nginx zaten varsa onu kullanır (mevcut siteler bozulmaz). Ayrıntılar, Cloudflare ve güvenlik notları: [docs/INSTALL.md](docs/INSTALL.md). Supabase Cloud ile farklar: [docs/DIFFERENCES.md](docs/DIFFERENCES.md).

## MCP (AI araçları)

Panelde **Ayarlar → AI** → token oluştur (üyeler de kendi token'larını oluşturabilir). Claude Code:

```bash
claude mcp add --transport http --scope user hangar https://<panel>/mcp --header "Authorization: Bearer <token>"
```

Telefondaki Claude ve Claude Code bulut oturumları için: claude.ai → Ayarlar → Connectors → özel connector, adres `https://<panel>/mcp`, istek başlığı `authorization: Bearer <token>`.

Hangar'ın kendi MCP sunucusu; araçlar ne yönettiklerine göre gruplu:

- `supabase_*`: proje aç/kopyala/sil/durdur, SQL ve migration, tablolar, tipler, güvenlik önerileri, loglar, Auth ayarları (site adresi, yönlendirmeler, e-posta onayı, OAuth, SMTP), Edge Functions ve sırları, Storage bucket'ları, adresler, yedek, PITR, Supabase sürümü, kaynak sınırı, istatistik, kopya → canlı şema farkı, Supabase doküman araması, supabase.com ⇄ Hangar taşıma.
- `app_*`: uygulama oluştur (Git reposundan ya da kod yükleyerek), dosyaları listele/oku/yaz, deploy, build logu, loglar, env, gizli dosyalar, başka bir uygulamanın alan adında yol (`/api/`), izlenen yollar, GitHub kontrolleri geçince deploy, geri al, zamanlanmış işler ve işçiler, istatistik.
- `service_*`: tek tıkla şablonlar: servisler (Postgres, MongoDB, Redis; `category` = `database`) ve hazır uygulamalar (Umami, Plausible, Uptime Kuma; `category` = `app`, panelde Uygulamalar altında): oluştur (`service_create`, `type` = şablon), bağlantı bilgisi, boyut, yedek.
- `hangar_*`: genel durum (çağıranın kotası ve kullanımı dahil), gruplar (`hangar_groups`), bütün adresler (`hangar_domains`: listele, ekle, değiştir, kaldır), DNS kontrolü, bir adresi sunucudan açıp kontrol etme, uptime, üyelerin kotaları (`hangar_user_quota`, yönetici), bildirim kanalları (`hangar_notifications`, yönetici: listele, test gönder), geri dönüş tatbikatı (`hangar_restore_drill`, yönetici: son rapor, kayıtlı anahtarla başlat, iptal).

Ayrıca bir skill (`hangar-build-app`) ve hazır komut (`build_app`): "şu uygulamayı yap ve şu adreste yayına al" için baştan sona yol (Supabase projesi, RLS'li tablolar, auth adresleri, şablondan Next.js, kod, deploy, kontrol). Token tek projeye ve/veya salt-okumaya sınırlanabilir.

## Kod yükleyerek deploy (Vercel gibi)

Git reposu olmayan uygulamaların kodu Hangar'da durur (tek kopya). Panelden klasör/zip, yapay zekâdan `app_write_files`, bilgisayardan:

```bash
tar czf - --exclude=node_modules --exclude=.next --exclude=.git . | curl -T - -H "Authorization: Bearer <token>" "https://<panel>/api/apps/<uygulama>/source/archive?deploy=1"
```

`node_modules`, build klasörleri, `.git`, `.env` dosyaları ve `.gitignore`/`.hangarignore`'daki her şey sunucuda da elenir.

## Statik siteler (container'sız)

Statik site (düz HTML, Vite/React build'i…) alan adıyla yayındaysa **container çalışmaz**: build bir kez yapılır, çıkan dosyalar `$HANGAR_HOME/sites/<uygulama>/<deploy>/` altına kopyalanır ve doğrudan proxy (sunucudaki nginx ya da Hangar'ın Caddy'si) sunar. Bellek kullanımı sıfır. Geri dönüş anında olur (eski deploy'un klasörü; silinmişse saklanan imajdan yeniden çıkarılır). Panelde "Statik · sunucusuz" yazar.

Varsayılan davranış:

- HTTP → HTTPS; `X-Frame-Options: SAMEORIGIN` ve `X-Content-Type-Options: nosniff` her yanıtta; gzip.
- Temiz adresler (kapatılabilir): `/hakkinda` → `hakkinda.html`, `/hakkinda.html` → 301 `/hakkinda`, `/index.html` → 301 `/`.
- Önbellek: CSS/JS/görsel/font (`css js png jpg jpeg gif ico svg webp avif woff woff2 ttf eot map`) `public, max-age=3600`; HTML ve diğer her şey `no-cache, must-revalidate`; ETag açık.
- Bulunamayan adres gerçek 404 döner; sitede `404.html` varsa o gösterilir.
- **SPA modu** (otomatik / açık / kapalı): açıkken bilinmeyen adresler `index.html`'i açar. Otomatik: Vite/React build'inde `404.html` yoksa ya da `_redirects`'te `/* /index.html 200` varsa açık.
- Nokta ile başlayan dosyalar (`.well-known` hariç), sembolik bağlantılar, `_redirects` ve `_headers` yayınlanmaz.

Sitenin kendi kuralları build çıktısının kökündeki iki dosyadan okunur (Netlify / Cloudflare Pages biçimi):

```text
# _redirects: kaynak hedef [durum]   (durum: 301 varsayılan, 302, 303, 307, 308; 200 = yeniden yazma)
/privacy        /privacy-policy
/blog/*         /yazilar/:splat       301
/eski           https://example.org/yeni 308
/app/*          /app/index.html       200
```

```text
# _headers: yol satırı (sonda * = altındaki her şey), altında girintili "Ad: değer"
/assets/hero-frames/*
  Cache-Control: public, max-age=31536000, immutable
/*
  Content-Security-Policy: default-src 'self'
```

Yönlendirmeler her zaman uygulanır (dosya olsa da); 200 yeniden yazma yalnızca o yolda dosya yoksa. Sorgu dizesi korunur. Aynı başlığı birden çok kural koyarsa sonraki kazanır. Desteklenmeyen ya da güvensiz satırlar (boşluk, tırnak, süslü parantez, `;` `$` `\` içeren yollar; `:isim` yer tutucuları; `Content-Type` gibi sunucunun koyduğu başlıklar) deploy logunda uyarıyla atlanır; sunucu ayarını asla bozmaz. Sınırlar: 500 yönlendirme, 100 başlık kuralı, dosya başına 256 KB.

**Alan adları** (üst menü → Alan adları, API `GET/POST/PATCH/DELETE /api/domains`, MCP `hangar_domains`): Hangar'ın sunduğu bütün adresler, alan adı başına bir kart: uygulamaların, servislerin ve Supabase projelerinin ana adresleri, yönlendirmeler, projelerin ek adresleri ve yollar (`example.com/api/`). Kartın satırları cümle gibi okunur: `/` → Shop web sitesi, `/api/` → Shop API · /users olarak iletilir, `www.example.com` → example.com'a yönlendirir, `/eski` → https://google.com (kalıcı). Başlıkta tek bir durum: her şey yolundaysa sessiz (HTTPS hazırsa küçük yeşil nokta), değilse ne olduğu (sertifika bekleniyor / alınamadı, DNS bu sunucuyu göstermiyor) ve "Nasıl düzeltirim?" altında eklenecek DNS kaydı; birden çok sunucuda sunucunun adı. DNS durumu arka planda kontrol edilir ve birkaç dakika saklanır (liste beklemez). Satır ve alan adı işlemleri "⋯" menüsünde (düzenle, ana adres yap, kaldır, bu adrese yol ekle). Arama ve filtre: Tümü / Hangar'a gidenler / Yönlendirmeler / Sorunlu. Yönetici hepsini, üye yalnızca kendi kaynaklarının adreslerini ve kendi yönlendirmelerini görür ve değiştirir (kotadaki izinli alan adı kalıpları geçerli). Kaynak sayfalarının başında o kaynağın adresleri, aynı ifadelerle, ve "Alan adlarında yönet" bağlantısı. **Adres ekle** iki adım: 1) adresi yaz (`example.com`, `www.example.com`, `example.com/eski-sayfa`; altında nasıl okunduğu: "example.com alan adının /eski-sayfa yolu"), 2) **Hangar'daki bir şeyi göster** (aranabilir uygulama / web servisi / Supabase projesi listesi) ya da **Başka bir adrese yönlendir**. Kaydetmeden önce tek satırlık özet. Hangar karar verir:

- Yolsuz adres, hedefin ana adresi yok → ana adresi olur.
- Yolsuz adres, hedefin ana adresi var → yönlendirme (301; uygulama ve servis) ya da ek adres (Supabase projesi); "Ana adres yap" ile ana adres olur, eskisi yönlendirme (projede ek adres) olarak kalır.
- Yollu adres → bir uygulamaya yol. Alan adının kökü aynı sunucudaki başka bir uygulamadaysa yol ona eklenir; alan adı hiç kullanılmıyorsa **yalnızca yollardan oluşan adres** açılır: kökü 404 döner, yalnızca yollar sunulur, sertifika ve DNS her adres gibi. "Yolu çıkararak ilet" (`example.com/api/users` → uygulamaya `/users`), Gelişmiş'te zaman aşımı.
- "Başka bir adrese yönlendir" → **herhangi bir adrese** (`https://example.org/sayfa`): kalıcı (301) ya da geçici (302); "Yolun geri kalanını koru" açıksa yolun devamı ve sorgu eklenir (`example.com/eski-sayfa/a?x=1` → `https://google.com/a?x=1`; alan adının tamamında varsayılan açık, bir yolda kapalı). Alan adının tamamı (o ad yalnızca yönlendirir) ya da bir yolu (`/eski-sayfa` ve altı) olabilir. Yol yönlendirmesi bir uygulamanın ana adresine, yalnızca yollardan oluşan bir adrese ya da yönlendiren bir adrese eklenir; kullanılmayan bir adreste yalnızca yollardan oluşan adres açılır. Bir yol ya uygulamanın ya da yönlendirmenin; ikisi birden olmaz. Hedef yalnızca `http(s)://` adresi olabilir; boşluk, tırnak, süslü parantez, `< > \ ; $ # ^ |` ve kontrol karakteri kabul edilmez (adres sunucu ayarına yazılır; agent da yeniden kontrol eder), en fazla 2000 karakter, kendine yönlendiremez. Üyede kotanın alan adı kalıpları adrese uygulanır, hedef serbesttir. Yönlendiren adresin sitesi giderse (ör. kökteki uygulama silinir) yol yönlendirmeleri çalışmaya devam eder: adres yalnızca yollardan oluşan adrese döner. nginx: `return 301/302`, Caddy: `redir`; sertifika her adres gibi. MCP: `hangar_domains` `{address, redirect: "https://…", permanent, keep_path}`. Bir uygulamanın, servisin ya da projenin ana adresine giden ve onu izleyen eski tür yönlendirme (`www` → ana adres) "Hangar'daki bir şeyi göster" ile aynı kalır.

Eklenince eklenecek DNS kaydı (ya da "Cloudflare'de otomatik") ve sertifika durumu canlı gösterilir. Düzenleme aynı pencerede, dolu gelir (hedef, önek çıkarma, zaman aşımı, yönlendirme adresi, 301/302, yolu koruma; bir yol uygulamadan yönlendirmeye ya da tersine çevrilebilir); "Ana adres yap" ve kaldır "⋯" menüsünde. Bir uygulamanın ana adresi kaldırılırken başka uygulamalar o adreste yol karşılıyorsa adres yalnızca yollardan oluşan adrese döner (yollar çalışmaya devam eder); yönlendirmeleri ya da "tanımsız alan adları" ayarı varken kaldırılamaz. Supabase projesinin ana adresi ve servisin adresi kaldırılamaz (başka bir adres ana yapılır). Yalnızca yollardan oluşan adresi aynı sunucudaki bir uygulama ana adres olarak alabilir; yollar o uygulamanın sitesine geçer. Yeni uygulama formunda (ve MCP `app_create` `domain`, API `domain` ya da `address`) yollu adres yazılabilir: uygulama ana adressiz oluşur ve o yolu karşılar (sunucu seçilmediyse adresin sunucusu). DNS ve Cloudflare ayarları aynı sayfada, "DNS otomasyonu" sekmesinde.

**Yönlendirilen alan adları** (her uygulama için, statik olmasa da): Ayarlar → "Yönlendirilen alan adları" ya da MCP `app_update` `redirect_domains`. Örn. `www.example.com` → 301 `https://example.com` (yol ve sorgu korunur); her birine sertifika ve (Cloudflare varsa) DNS kaydı otomatik.

## Uygulamalar: bağlantılar, gizli dosyalar, yollar, izlenen yollar

**Bağlantılar** (Ayarlar → "Bağlantılar", API `supabaseProject` / `supabaseSecret` / `services`, MCP `app_update`): uygulamanın kullandığı Supabase projesi (en fazla bir) ve servisler (veritabanı, önbellek…; bağlantı bilgisi olan her şablon) tek listede, her biri bir anahtarla. Açılınca eklediği değişkenlerin adları altında yazar. Supabase projesi adresini ve anahtarlarını build ve çalışma sırasında ekler (`SUPABASE_URL`, `NEXT_PUBLIC_SUPABASE_URL`, `VITE_SUPABASE_URL` ve `…_ANON_KEY` / `…_PUBLISHABLE_KEY`; "Secret anahtarı da ekle" ile `SUPABASE_SECRET_KEY` ve `SUPABASE_SERVICE_ROLE_KEY`). Bir veritabanı bağlantı adresini ekler (`<KISAAD>_URL`; türünün tek bağlısıysa `DATABASE_URL` / `MONGODB_URI` / `REDIS_URL` gibi adlar da) ve uygulamayı servisin özel ağına alır: veritabanlarına yalnızca bağlı uygulamalar erişir. Başka sunucudaki bir veritabanı ve kendi sunucusu dışında alan adı olmayan bir Supabase projesi bağlanamaz (listede sebebiyle kapalı görünür). Değişkenler sekmesinde "Bağlantılardan gelen değişkenler" hangi adın hangi bağlantıdan geldiğini gösterir (API `GET /api/apps/<ad>/env` → `sources`, yalnızca adlar); aynı adla tanımlanan değişken önceliklidir. Bağlantılar grup önerilerini ve grup sayfasındaki okları da belirler.

**Gizli dosyalar** (Değişkenler → "Gizli dosyalar", API `GET/PUT/DELETE /api/apps/<ad>/files`, MCP `app_secret_files`): Apple `.p8` anahtarı, Google servis hesabı JSON'u gibi dosyalar. Her dosya için container içindeki mutlak yol seçilir (ör. `/run/secrets/apple.p8`; `/etc/hosts`, `/proc`, `/sys`, `/dev` gibi sistem yolları olmaz); uygulama başına en fazla 20 dosya, dosya başına 256 KB. Panelin kayıt veritabanında şifreli durur (kayıt yedeğiyle birlikte yedeklenir), bir daha okunamaz: API, panel ve MCP yalnızca yol, boyut, sha256'nın başı ve son değişiklik zamanını verir. Her deploy, geri dönüş ve başlatma/yeniden başlatmadan önce uygulamanın sunucusuna yazılır (`$HANGAR_HOME/apps/<ad>/files/`, klasör 700, dosya 444) ve uygulamanın container'ına, işçilerine ve zamanlanmış işlerine salt okunur bağlanır; build sırasında yoktur. Değişiklik yeniden deploy ile uygulanır (yalnızca var olan bir dosyanın içeriği değiştiyse yeniden başlatmak da yeter); panel bunu deploy edilene kadar gösterir. Taşımada yeni sunucuya, silmede dosyalar da gider.

**Yollar** (Alan adları sayfası, Ayarlar → "Yollar", API `GET/PUT /api/apps/<ad>/routes`, MCP `app_routes` / `hangar_domains`): bir uygulama, aynı sunucudaki başka bir uygulamanın ana alan adının (ya da yalnızca yollardan oluşan bir adresin) bir yolunu da karşılar. Örn. statik site `example.com`'da, API uygulaması `example.com/api/` (önek kaldırılır: `/api/x` → `/x`) ve `example.com/socket.io/` (kaldırılmaz) yollarında. WebSocket çalışır; her yolun zaman aşımı 10-86400 sn (varsayılan 60). Yol `/` ile başlayıp biter, `/` tek başına olmaz; bir alan adında her yol tek bir uygulamanın, uygulama başına en fazla 20 yol. Sitenin geri kalanından önce gelir (statik sitenin aynı yoldaki `_redirects` kuralı atlanır); yolu karşılayan uygulama durmuşsa 503. Alan adının sahibi başka sunucuya taşınır, adresini değiştirir ya da silinirse yol devre dışı kalır ve sebebi uygulamanın sayfasında yazar; sahibin sayfasında da kendi adresine eklenen yollar görünür. İstekler yolu karşılayan uygulamanın istatistiğine sayılır.

**İzlenen yollar** (Ayarlar → Kaynak, MCP `app_update` `watch_paths`): GitHub'dan push'ta otomatik deploy edilen bir uygulama yalnızca bu klasör ya da dosyalarda değişiklik varsa deploy edilir (ör. `backend/` ve `website/` aynı repoda iki uygulama). Varsayılan: uygulamanın kök klasörü; kök klasör boşsa her push. Push'taki dosya listesi bilinmiyorsa (çok büyük push, commit'siz force-push) deploy edilir; elle deploy her zaman build eder.

**GitHub kontrolleri geçince deploy** (Ayarlar → Kaynak, API `deployAfterChecks` / `requiredChecks`, MCP `app_update` `deploy_after_checks` / `required_checks`; varsayılan kapalı): push hemen deploy edilmez, Deploy'lar listesinde "kontroller bekleniyor" olarak o commit'in kontrollerini (GitHub Actions işleri ve diğer check run'lar, commit status'ları) adları ve durumlarıyla gösterir. Hepsi geçince tam o commit build edilir (branch o arada ilerlediyse bile); biri geçmezse, iptal edilirse ya da zaman aşımına uğrarsa deploy "atlandı" olur, sebebi yazar ("GitHub kontrolleri geçmedi: test") ve sunucuda hiçbir şey değişmez. Gerekli kontroller listesi boşsa commit'teki bütün kontroller (Hangar'ın kendisininkiler hariç) beklenir; doluysa yalnızca o adlar (`test`, `test (20)` gibi matris işlerini de kapsar). Commit'te hiç kontrol yoksa 2 dakika beklenir (CI geç başlayabilir), sonra deploy edilir ve build logunda yazar; en fazla 60 dakika beklenir. Bekleyen bir deploy varken yeni push gelirse eskisi iptal olur, yalnızca son commit deploy edilir. Elle deploy (panel, MCP) beklemez ve bekleyeni iptal eder. GitHub olayları (`check_run`, `check_suite`, `status`) anında, kaçan olaylar için 30 saniyede bir sorgu kontrol eder. GitHub App'in **Checks: Read** ve **Commit statuses: Read** izinleri ve bu üç olay gerekir: yeni bağlanan GitHub App'lerde zaten vardır; daha önce bağlandıysa GitHub'da uygulamanın ayarlarından (Permissions & events) izinleri ve olayları ekle, sonra her kurulum yeni izinleri onaylamalı (GitHub e-postayla sorar; kurulum ayarlarından da kabul edilir). Panel eksik izni ayarın altında gösterir; izinsiz bir kurulumda deploy sebebi yazılarak atlanır.

**Bağlantı zaman aşımı** (Ayarlar → Gelişmiş, MCP `app_update` `proxy_timeout`): uygulamanın kendi alan adında bağlantının veri gelmeden açık kalacağı süre (10-86400 sn). Varsayılan: nginx'te 1 saat, Caddy'de sınırsız. WebSocket her iki modda da çalışır; Caddy yeniden yüklenince açık akışlar 5 dakika daha korunur.

**Dağıtım** (Ayarlar → Gelişmiş, MCP `app_update` `deploy_strategy`): varsayılan **kesintisiz**: yeni sürüm eskisinin yanında başlar, sağlık kontrolünden geçince trafik ona geçer, sonra eskisi kapanır. **Tek kopya**: önce eski sürüm durur (birkaç saniye kesinti), sonra yeni sürüm başlar; yeni sürüm sağlık kontrolünden geçemezse eskisi yeniden başlatılır. Uygulama kendi içinde zamanlanmış işler çalıştırıyorsa (ör. her dakika ödeme tahsilatı) tek kopya seç: iki sürüm aynı anda çalışmaz.

**Tanımsız alan adlarını bu uygulamaya yönlendir** (Ayarlar → Gelişmiş, API `catchAll`, MCP `app_update` / `app_create` `catch_all`; varsayılan kapalı): sunucuda hiçbir siteye ait olmayan her ad bu uygulamaya gelir; uygulama isteği `Host` başlığına göre ayırır (Cloudflare for SaaS arkasındaki ya da wildcard DNS kullanan SaaS uygulamaları). Sunucu başına en fazla bir uygulama (başka uygulama karşılıyorsa hata onun adını söyler; taşımada da kontrol edilir) ve uygulamanın bir ana alan adı olmalı. Bilinmeyen bir ada sertifika alınamaz, yanıt ana alan adının sertifikasıyla verilir: önde TLS'i sonlandıran bir proxy (Cloudflare SSL modu **Full**; Full (strict) bu sertifikayı kabul etmez) olduğunda kullanışlıdır. nginx: 80 (HTTPS'e yönlendirir) ve 443'te `default_server`; sunucunun nginx'inde o portta zaten bir `default_server` varsa Hangar onu bozmaz ve uygulamanın sayfasında hata gösterir. Caddy: `https://` sitesi ve `fallback_sni` (deneysel Caddy ayarı); yalnızca HTTPS. Açık bir uygulama yoksa nginx modunda Hangar bilinmeyen adları reddeder (80'de yanıtsız 444, 443'te TLS el sıkışması reddedilir; nginx ≥ 1.19.4), böylece bilinmeyen bir ad rastgele bir Hangar sitesini açmaz.

## Gruplar

Bir ürün çoğu zaman birkaç kaynaktan oluşur (ör. statik site + `/api` yolunu karşılayan API uygulaması + Redis). Bunlar bir **grupta** toplanır: Genel bakışta grup tek düğüm olur (her sunucuda, o sunucudaki üyeleriyle; değer üyelerin toplam belleği, durum en kötü üyenin durumu), tıklayınca sağ panelde üyeler ve container'ları listelenir. Grup yalnızca bir etikettir: çalışmayı, deploy'u ve bağlantıları değiştirmez.

- Bir uygulama, servis ya da Supabase projesi en fazla bir gruptadır; üyeler farklı sunucularda olabilir.
- **Yeni grup**: Genel bakıştaki Gruplar panelinde, Uygulama / Servis / Supabase listelerinde ("Gruplar"ın yanında) ve Gruplar penceresinde. Ad ve kullanıcının uygulama, servis ve Supabase projelerinden oluşan, türe göre ayrılmış, aranabilir bir liste; başka gruptaki bir kaynak seçilince "… grubundan taşınır" yazar. Oluşturunca grup sayfası açılır.
- Kaynak sayfasında **Grup** seçicisi ("Gruba ekle" / "Grup: …"; var olan grup, yeni grup, başka kaynaklarla yeni grup, grup yok). Uygulama, servis ve Supabase listelerinde grup etiketi ve filtre; **Gruplar** penceresinde ad değiştirme ve silme (üyeler grupsuz kalır).
- **Öneriler**: Hangar birlikte çalışan grupsuz kaynakları bulur (uygulamanın bağlı servisleri, bağlı Supabase projesi, başka uygulamanın alan adında yol, aynı repodan farklı klasörlerdeki uygulamalar) ve tek tıkla gruplamayı önerir ("Grupla" / "Önerme"). Kendiliğinden gruplamaz.
- Üye kullanıcılar yalnızca erişebildikleri kaynakları görür ve taşır; erişemedikleri üyesi olan bir grubu yeniden adlandıramaz ya da silemez.
- **Grup sayfası** (mimari görünüm, `/groups/<grup>`; Genel bakıştaki grup panelinde "Aç", Gruplar penceresi ve listelerdeki grup etiketi): her kaynak bir kart (uygulama: türü, alan adı, durum, bellek; servis: türü, durum, bellek ve altında veri volume'ları; Supabase projesi: bileşenleri, veritabanı ve Storage klasörü; uygulamanın worker ve cron işleri ayrı küçük kartlar). Oklar kullanandan kullanılana: uygulama → bağlı servis ("kullanır"), uygulama → Supabase projesi, alan adının sahibi → yolu karşılayan uygulama (etiket: `/api/`), worker/cron → uygulaması. Başka sunucudaki kaynakların kartında sunucu adı yazar. Yerleşim kendiliğinden katmanlıdır (üstte siteler, ortada API'ler, altta veritabanları); arka planı sürükleyerek kaydır, tekerlek ya da düğmelerle yakınlaş, kartları sürükleyerek yerleştir. Yerleşim grupta saklanır, herkes aynısını görür; "Düzeni sıfırla" otomatik yerleşime döner. Karta tıklayınca sağda ayrıntılar (durum, bellek/CPU, alan adları, son deploy, container'lar, bağlantılar) ve işlemler (sayfasını aç, yeniden başlat, yeniden deploy, cron'u şimdi çalıştır, gruptan çıkar); Esc kapatır. **Üye ekle** aynı listeyle (grubun üyeleri hariç) gruba kaynak ekler.
- API: `GET/POST /api/groups`, `GET/PATCH/DELETE /api/groups/<grup>`, `POST /api/groups/<grup>/members` (`{"members": [{"type": "app", "slug": "web"}]}`; başka gruptakiler taşınır), `GET /api/groups/<grup>/graph` (kartlar, oklar, kayıtlı yerleşim), `PUT /api/groups/<grup>/layout` (`{"positions": {"app:web": [x, y]}}` ekler, `{"positions": null}` sıfırlar; herkes yalnızca görebildiği kartları değiştirir), `PUT /api/{apps,services,projects}/<ad>/group` (`{"group": "<grup>"}`, `{"group": null}` ya da `{"newGroup": "<ad>"}`). MCP: `hangar_groups` (`get`: aynı mimari, AI'ın anlatabilmesi için düğümler ve oklar).

## Tek tıkla servisler ve hazır uygulamalar

Şablonlar [templates/services/](templates/services/) altında (resmi imajlar). İki tür vardır, şablonun `service.json`'undaki `category`'ye göre:

- **Servisler** (`database`; ileride kuyruk, önbellek, depolama gibi başka türler): uygulamaların arkada kullandığı altyapı. Panelde **Servisler** → Yeni servis; uygulamalara Bağlantılar'dan bağlanır.
- **Hazır uygulamalar** (`app`: Umami, Plausible, Uptime Kuma): kendi adresiyle açılan web uygulamaları. Panelde **Uygulamalar** listesinde, kendi kodunla kurduğun uygulamaların yanında ("hazır" etiketiyle) görünür; **Yeni uygulama** → Hazır uygulama ile kurulur, sayfası `/apps/ready/<ad>`.

İkisi de içeride aynı modeldir: API `/api/services`, MCP `service_*` araçları (`service_create` `type` = şablon), aynı yedek, boyut ve taşıma. Yeni bir şablon, `category`'sine göre kod değişmeden doğru yerde görünür.

| Şablon                                   | RAM (boşta, ölçülen) | RAM sınırı: Küçük / Orta / Büyük                 | Yedek                                                   |
| ---------------------------------------- | -------------------- | ------------------------------------------------ | ------------------------------------------------------- |
| PostgreSQL 17                            | ~30 MB               | 256 MB / 512 MB / 1 GB                           | pg_dump                                                 |
| MongoDB 8                                | ~110 MB              | 512 MB / 1 GB / 2 GB                             | mongodump                                               |
| Redis 8                                  | ~5 MB                | 128 MB / 256 MB / 1 GB (veri: 80 / 160 / 640 MB) | RDB anlık görüntüsü                                     |
| Umami (+ kendi Postgres'i)               | ~220 MB              | 576 MB / 768 MB / 1,5 GB                         | pg_dump                                                 |
| Uptime Kuma 2                            | ~100 MB              | 256 MB / 384 MB / 768 MB                         | veri diski (birkaç saniye durdurularak)                 |
| Plausible CE 3 (+ Postgres + ClickHouse) | ~650 MB              | 1,25 GB / 2 GB / 3,5 GB                          | pg_dump + ClickHouse diski (birkaç saniye durdurularak) |

**Boyut** (Küçük, Orta, Büyük): sadece gereken çalışsın diye her servis bir boyutla kurulur; yeni servislerde varsayılan **Küçük**. Boyut sadece Docker bellek sınırı değildir, içindeki ayarlar da ona göre seçilir, yoksa servis sınıra çarpıp öldürülür:

- **PostgreSQL**: `shared_buffers` sınırın ~%25'i (64 / 128 / 256 MB), `max_connections` 40 / 100 / 120, `work_mem` 2 / 4 / 8 MB, `maintenance_work_mem`, autovacuum işçileri ve paralel sorgu boyuta göre; JIT Küçük ve Orta'da kapalı. Orta, Postgres'in kendi varsayılanıdır.
- **MongoDB**: WiredTiger önbelleği 0,25 / 0,5 / 1 GB (en büyük bellek kullanıcısı; varsayılanı sınıra göre kendisi seçer), bağlantı sınırı 100 / 200 / 500. Teşhis verisi toplama (FTDC, `diagnostic.data`) ve mongosh telemetrisi/log dosyaları kapalı.
- **Redis**: `maxmemory` sınırın ~%60'ı (kalanı kaydetme sırasındaki fork ve parçalanma için). Ayrıca **kullanım**: _Kalıcı veri / kuyruk_ (varsayılan: dolunca yazmayı reddeder, hiçbir anahtar silinmez, AOF açık; BullMQ, oturum, sayaç için) ya da _Önbellek_ (dolunca en az kullanılan anahtarları siler, AOF kapalı, sadece arada bir anlık görüntü).
- **Umami / Uptime Kuma**: Node bellek sınırı (`--max-old-space-size`); Umami'nin Postgres'i de küçük ayarlarla. Uptime Kuma yeni kurulumda SQLite ile başlar (kurulum sihirbazındaki gömülü MariaDB çok daha fazla bellek ister).
- **Plausible**: ClickHouse en büyük parça. Önbellekleri (mark cache 64 / 128 / 256 MB), eş zamanlı sorgu sayısı, arka plan iş parçacıkları küçültülür; sunucu bellek tavanı sınırın %75'i (sorgu başarısız olur, ClickHouse öldürülmez), büyük GROUP BY / ORDER BY diske taşar. ClickHouse'un kendi sistem log tabloları (`query_log`, `trace_log`, `metric_log`, `part_log`…) ve log dosyaları kapalı: Plausible bunları okumaz, durmadan büyürler. Plausible'ın Postgres'i de küçük ayarlarla.

Boyut sonradan servis sayfasındaki **Boyut** kartından (ya da MCP `service_update` `size`) değişir: container'lar yeni sınır ve ayarlarla yeniden oluşturulur (birkaç saniye kesinti), veri korunur; durmuş servis bir sonraki başlatmada yeni ayarlarla açılır. Boyutlardan önce kurulmuş servisler hiç dokunulmadan eskisi gibi çalışır (panelde "Eski ayarlar"); bir boyut seçilince compose dosyaları güncel şablonla yenilenir. Taşıma ve felaket kurtarmada servis aynı boyutla kurulur (eski servisler, bellek sınırlarına uyan en küçük boyutla: eski varsayılanların hepsi Orta).

Servisler (veritabanları) sadece sunucunun içine açıktır (istenirse panelden internete açılır). Bir uygulamaya bağlanınca (uygulamanın Ayarlar → Bağlantılar) uygulama servisin özel ağına katılır ve `DATABASE_URL` / `MONGODB_URI` / `REDIS_URL` ile `<KISAAD>_URL` değişkenlerini alır. Yedekler proje yedekleriyle aynı yere, aynı anahtarla şifreli gider; geri yükleme servisin verisinin yerine geçer.

## Birden fazla sunucu (isteğe bağlı)

Hangar tek sunucuda eksiksiz çalışır. Daha fazla sunucu istenirse: panel → Ayarlar → Sunucular → **Sunucu ekle**. Panel o sunucuya özel tek satırlık bir komut verir:

```bash
curl -fsSL https://<panel>/api/nodes/install.sh | sudo sh -s -- hgn_…
```

Komut Hangar'ı panelden indirir (GitHub gerekmez), sunucuda derler ve sadece ajanı başlatır. Ajan panele kendisi bağlanır (`wss://<panel>/api/nodes/connect`): eklenen sunucuda port açmak, VPN ya da firewall ayarı gerekmez, giden HTTPS yeterli. Sunucunun anahtarı sadece özet (hash) olarak saklanır; panelden çıkarılan sunucunun anahtarı hemen geçersiz olur. Panel güncellenince bağlı sunucular da aynı sürüme kendiliğinden güncellenir. ARM ve x86 sunucular karışık kullanılabilir (her sunucu kendi imajını derler).

Uygulama ve servis oluştururken (panelde ya da MCP'de `server`) hangi sunucuda çalışacağı seçilir; adres o sunucuya yönlenir (Cloudflare kaydı varsa otomatik). Supabase projeleri de her sunucuya kurulabilir (Studio, yedek, PITR, MCP araçları orada çalışır). Bir uygulama, bağlandığı servislerle aynı sunucuda olmalı; adresi olan bir Supabase projesine her sunucudan, adresi olmayana yalnızca kendi sunucusundan bağlanılabilir. Uygulama, servis ve projeler panelden başka sunucuya taşınabilir; uptime kontrolleri her sunucudan yapılır. Genel bakış ekranı her sunucuyu ayrı bir merkez olarak gösterir; birine tıklayınca ona yakınlaşır.

Sunucular birbirini izler: bağlı bir sunucu 3 dakikadan uzun koparsa panel haber verir; ana sunucunun kendisi giderse (panel de bildirim gönderemez) bağlı sunucular bunu yaklaşık 3 dakika sonra fark edip "Sunucuya ulaşılamıyor / tekrar bağlandı" olayını alan bildirim kanallarına (Telegram, Discord, Slack, ntfy, webhook; e-posta hariç) doğrudan yazar, geri geldiğinde kesinti süresiyle bir mesaj daha gelir. Bkz. [Bildirimler](#bildirimler).

## Bildirimler

Ayarlar → **Bildirimler** → **Kanal ekle**: tür seç, ayarlarını gir ("Test gönder" kaydetmeden önce dener), hangi olayları alacağını işaretle. Her kanal kendi olaylarını seçer (Sunucu, Deploy, Yedek, Güvenlik, Güncelleme, Rapor gruplarında); varsayılan önemli olanlardır, haftalık rapor bir e-posta kanalı varsa varsayılan olarak e-postaya gider. Listede her kanalın hedefi, olayları, son gönderimi (başarısızsa hatası), aç/kapa düğmesi ve "Test gönder" görünür.

| Tür      | Ne gerekir                                                                                                                      | Nasıl görünür                                                                                                                                            |
| -------- | ------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Telegram | @BotFather'dan bot token'ı, sonra "Sohbeti bağla" (bota son yazan sohbet ya da grup). Aynı botla birden çok sohbet eklenebilir. | HTML mesaj                                                                                                                                               |
| E-posta  | Alıcılar ve/veya "Tüm yöneticiler"; Ayarlar → E-posta'daki ortak SMTP ile gönderilir                                            | HTML + düz metin                                                                                                                                         |
| Discord  | Kanal webhook adresi (`…/api/webhooks/<id>/<token>`)                                                                            | Önem derecesine göre renkli kart, alanlar, panel bağlantısı                                                                                              |
| Slack    | Incoming webhook adresi (`https://hooks.slack.com/…`)                                                                           | Renkli blok mesaj                                                                                                                                        |
| ntfy     | Sunucu (varsayılan `https://ntfy.sh`), konu, isteğe bağlı erişim token'ı                                                        | Önem derecesine göre öncelik (kritik = 5) ve etiket, tıklayınca panel                                                                                    |
| Webhook  | Adres, isteğe bağlı imza anahtarı                                                                                               | JSON: `source`, `panel`, `event`, `severity` (`info`/`ok`/`warn`/`critical`), `title`, `body`, `link`, `fields`, `text` (eski biçimdeki tam metin), `at` |

Webhook imzası: anahtar girilmişse her istekte `X-Hangar-Timestamp` (unix saniye) ve `X-Hangar-Signature: sha256=<hex>` başlıkları gelir; imza `HMAC-SHA256(anahtar, "<timestamp>.<gövde>")`.

Güvenlik: bot token'ı, webhook adresleri, erişim token'ı ve imza anahtarı veritabanında şifreli durur, tarayıcıya hiç gönderilmez. Discord, Slack, ntfy ve webhook adresleri `https://` olmalı ve bu makineye ya da özel ağa (localhost, 10.x, 172.16-31.x, 192.168.x, 169.254.x, 100.64/10, IPv6 yerel adresler, `.local`/`.internal` adlar; ad çözümlendikten sonra da) çıkamaz; Hangar'ın kendi ağındaki bir servise (ör. LAN'daki n8n) göndermek için `hangar.env`'e `HANGAR_NOTIFY_ALLOW_PRIVATE=n8n.lan,10.0.0.5` (ya da hepsi için `true`) yaz. Adres her gönderimde yeniden çözülür, denetlenen IP'ye bağlanılır ve yönlendirme izlenmez; bağlı sunucular da aynı kuralı kendi `hangar.env`'lerindeki `HANGAR_NOTIFY_ALLOW_PRIVATE` ile uygular. Uptime izlemeleri ve MCP `hangar_check_url` da yalnızca herkese açık adreslere gider (yönlendirmelerin her adımı yeniden denetlenir); özel ağdaki bir adresi izlemek için `HANGAR_UPTIME_ALLOW_PRIVATE` (aynı biçim) kullanılır. Her gönderim 15 sn zaman aşımıyla, her kanala ayrı yapılır: biri hata verirse ya da yavaşsa diğerleri etkilenmez, hata kanalın satırında görünür. Aynı olay aynı konu için tekrar etmez (kesinti sürdükçe dakikada bir mesaj gelmez).

Bağlı sunucular (ana sunucu giderse): panel, "Sunucuya ulaşılamıyor" ya da "Proje / uygulama çöktü" olayını alan açık kanalları (e-posta hariç: bağlı sunucuda SMTP istemcisi yok) gizli bilgileriyle birlikte her bağlı sunucuya gönderir; sunucu bunları `$HANGAR_HOME/config/alerts.json` (600) dosyasında tutar ve kesintiyi bu kanallara kendisi yazar.

Eski kurulumlar: güncellemeden önceki Telegram ve webhook ayarı ile E-posta sayfasındaki "Bildirimleri e-postayla da gönder" seçeneği ilk açılışta aynı olaylarla birer kanala dönüşür (`notify.json` yerinde kalır); taşınan webhook eski adresiyle, adres kuralına takılmadan çalışmaya devam eder.

## Sunucuyu paylaşmak

Hangar'a başka kişileri **üye** olarak davet edebilirsin (Ayarlar → Kullanıcılar → Davet et). Üye yalnızca kendi Supabase projelerini, uygulamalarını ve servislerini görür ve yönetir; sunucuları, yedek ayarlarını, bildirimleri, DNS'i, işlem kaydını ve diğer kullanıcıları göremez, kaynakları başka sunucuya taşıyamaz. Yöneticiler her şeyi görür ve hiçbir kotaya tabi değildir.

**Kota** (Ayarlar → Kullanıcılar → Kota; API `PUT /api/users/<id>/quota`, MCP `hangar_user_quota`): her üye için ayrı. Hazır boyutlar (Küçük: 1 GB, 1 çekirdek, 2 uygulama, 2 servis, 1 proje · Orta · Büyük) ya da özel; boş alan sınırsız demektir. "Varsayılan kota" daveti kabul eden yeni üyelere uygulanır; kotası olmayan üye (örn. bu özellikten önce eklenenler) sınırsızdır.

- **Sayı**: en fazla kaç Supabase projesi, uygulama ve servis.
- **Bellek**: çalışan kaynakların toplamı. Uygulama: bellek sınırı + açık işçiler (statik site 0); servis: boyutunun toplam sınırı ("Sınırsız" boyut bellek kotasıyla seçilemez); Supabase projesi: bileşenlerine göre tahmin (yaklaşık 140 MB + Auth 15, Data API 130, Storage 85, görsel dönüştürme 60, Realtime 245 MB). Durdurulmuş kaynak sayılmaz; yeniden başlatmak kota ister.
- **CPU**: kaynak başına en fazla kaç çekirdek (yeni kaynakların varsayılanı; boş bırakılamaz) ve isteğe bağlı toplam.
- **Sunucular**: hepsi ya da seçilenler. Oluşturma ve taşıma yalnızca izinli sunuculara; sunucu seçicide de yalnızca onlar görünür (ana sunucu izinli değilse ilk izinli sunucu seçilir).
- **Alan adları**: hepsi ya da yalnızca izin verilen kalıplar (`*.friends.example.com` alt adları kapsar, kendisini değil; `site.example.com` tam ad) ve istenirse varsayılan adres (`<kısa ad>.<HANGAR_DOMAIN_SUFFIX>`). Ana alan adları, yönlendirilen alan adları (herhangi bir adrese yönlendirenler dahil; hedef serbest), projelerin ek adresleri ve yalnızca yollardan oluşan adresler için geçerli.
- **Disk (esnek sınır)**: Docker volume'ları için taşınabilir bir sabit disk kotası yok. Hangar her kaynağın diskini ölçer (proje klasörü ve volume'ları, uygulamanın klasörü, statik dosyaları ve imajları, servisin volume'ları; `docker system df -v` ve `du`, 10 dakikada bir, kota varken) ve üye sınırı aşınca **yeni kaynak, kopya, geri yükleme ve deploy** açılmaz (geri dönüş açılır). Çalışan kaynaklar durmaz, veri yazmaya devam edebilir: bu bir sabit sınır değildir.

Kota kaynağın **sahibine** uygulanır: üyenin kaynağını kim değiştirirse değiştirsin (üye, yönetici, AI token'ı, GitHub push'u) üyenin kotası geçerli; aşmak için kotayı büyüt. Kotayı aşan her deneme açık bir Türkçe hatayla reddedilir ("Kotan dolu: en fazla 2 uygulama."), işlem kaydına yazılır ve yöneticiye bildirilir (Bildirimler → "Bir üye kotasına ulaştı"); kota değişiklikleri de işlem kaydındadır. Üye kendi kullanımını Hesap → "Kotan" kartında, yönetici herkesinkini Ayarlar → Kullanıcılar sayfasında görür; MCP'de `hangar_status` çağıranın kotasını ve kullanımını verir. Panel, REST API, MCP, kod yükleyerek deploy, kopyalama, geri yükleme, boyut ve bellek değişikliği ve taşıma aynı kontrollerden geçer.

**CPU sınırı** (herkes için, isteğe bağlı): uygulamada Ayarlar → Gelişmiş → "CPU sınırı" (`docker run --cpus`; işçiler ve zamanlanmış işler de aynı sınırla; bir sonraki deploy'da uygulanır), serviste "Bellek ve CPU" kartı (her container için `cpus:`, `HANGAR_CPUS`), Supabase projesinde Kaynak sınırı (her servis için, yönetici). Sınır container başınadır: birkaç container'lı bir servis ya da proje toplamda daha fazla çekirdek kullanabilir, kotanın CPU toplamı ise kaynak başına bir kez sayar.

Bilinmesi gereken: üyelerin container'ları ayrı ağlarda, bellek ve süreç sınırıyla ve `no-new-privileges` ile çalışır, veritabanları dışarı kapalıdır; ama **bütün container'lar sunucunun çekirdeğini paylaşır**. Bu, güvendiğin kişilerle (ekip, arkadaşlar, müşteri projeleri) bir sunucuyu paylaşmak için uygundur; tanımadığın kişilere karşı güçlü bir yalıtım sınırı değildir. Üye, deploy ettiği kodu sunucunda çalıştırır.

**Konteyner sıkılaştırma**: kullanıcıların kendi kodunu çalıştıran konteynerler (uygulamalar, işçiler, zamanlanmış işler) ayrıcalık yükseltmesi kapalı (`no-new-privileges`), süreç ve bellek sınırlı, Docker'ın varsayılan seccomp profiliyle çalışır; ayrıca web uygulamalarının ihtiyaç duymadığı Linux yetkileri kaldırılır: `NET_RAW` (ağda sahte paket / dinleme), `MKNOD`, `AUDIT_WRITE`, `SETFCAP`, `SETPCAP`, `SYS_CHROOT`. Bir uygulama bunlardan birine gerçekten ihtiyaç duyarsa sunucuda `HANGAR_APP_CAP_DROP` (virgülle liste ya da `none`) ile değiştirilebilir. Değişiklik uygulamanın bir sonraki deploy'unda geçerli olur.

## Sürümler ve güncelleme

Hangar sürüm numaraları kullanır (`VERSION` dosyası, ör. `0.1.0`); her sürümün notları [CHANGELOG.md](CHANGELOG.md)'de. Ayarlar → **Sistem** → **Sürüm**: çalışan sürüm ve commit, son güncelleme zamanı ve günlüğü, "Kontrol et", varsa "Güncelleme var: 0.3.0" ve **Neler yeni?** listesi, **Güncelle** (projeler, uygulamalar ve servisler çalışmaya devam eder), tüm **Değişiklik notları**. Bağlı sunucular ana sunucunun sürümünü izler; listede her birinin sürümü görünür.

**Güncelleme kanalı**: **Kararlı sürümler** yalnızca yayınlanan sürümlere (`vX.Y.Z` etiketleri; ön sürümler atlanır) günceller ve aradaki her sürümün notlarını gösterir; **En son (main)** (varsayılan) `main` dalındaki her değişikliği alır, yeni commit'leri konularına göre gruplar ve GitHub'da karşılaştırma bağlantısı verir. Varsayılanı `hangar.env`'de `HANGAR_UPDATE_CHANNEL=stable` ile değiştirilebilir; paneldeki seçim önceliklidir. Güncellemeler için token gerekmez; private bir fork'tan güncellenen kurulumlar repoyu GitHub App ile okur. Günlük kontrol yeni sürümü bildirir (olay "Güncelleme"). Sunucuda `./hangar version` checkout'un ve çalışan imajın sürümünü yazar. Sürüm çıkarmak: [docs/RELEASING.md](docs/RELEASING.md).

## Felaket kurtarma

Sunucu giderse: yeni sunucuda `./install.sh`, sonra

```bash
./hangar restore-all
```

Yedek deposunun bilgilerini ve yedek özel anahtarının (`hangar-backup.agekey`) yolunu sorar; bütün projeler, servisler ve uygulamalar en yeni yedeklerinden geri gelir. Eski hesabınla giriş yaparsın.

Gece alınan Hangar kayıt yedeği (`_hangar/…/hangar.tar.age`, aynı age anahtarıyla şifreli) kayıt veritabanını, ayar dosyalarını ve uygulamaların env / servislerin `.env` dosyalarını içerir; **bağlı sunuculardakiler de**: panel her bağlı sunucudan kendi uygulama ve servislerinin env dosyalarını bağlantısı üzerinden ister (sadece bellekte tutar), ana sunucunun ajanı bunları aynı arşive `servers/<sunucu>/apps/<ad>/env` ve `servers/<sunucu>/services/<ad>/.env` olarak koyar. O gece bağlı olmayan ya da cevap vermeyen bir sunucu yedeği durdurmaz: geri kalanı alınır, Yedekler ayarlarında "alındı, eksik" ve hangi sunucunun dosyalarının eksik olduğu görünür, "Yedek alınamadı" bildirimi de bunu yazar. Supabase projelerinin `.env`'i zaten her projenin kendi yedeğinde (`config.tar.age`), bu yüzden kayıt yedeğinde ayrıca yok.

Kodu yüklenerek kurulan (Git'siz) uygulamaların kodu da yedekte: ana sunucudakiler aynı arşivde (`apps/<ad>/source`); bağlı sunucudakiler bağlantı üzerinden taşınmaz, o sunucu kendi kodunu aynı ayarlar ve açık anahtarla şifreleyip kayıt yedeğinin yanına yükler (`_hangar/…/servers/<sunucu>/apps/<ad>/source.tar.age`). Bağlı sunucu kaybolup "Yedekten geri kur" ile yeniden kurulduğunda her uygulamanın en yeni kodu, uygulama yeniden derlenmeden önce yerine konur. Uygulama başına sınır 300 MB (açılmış hali; yükleme sınırı zaten 150 MB); sınırı aşan ya da o sırada bağlı olmayan sunucunun kodu o yedekte olmaz, yedek satırı ve bildirim bunu yazar.

Bağlı sunucular varsa `restore-all`:

- Sadece ana sunucudaki projeleri, servisleri ve uygulamaları geri kurar. Bağlı sunuculardakilere dokunmaz: o sunucular genelde ayaktadır, çalışmaya devam eder ve panelin adresi yeni sunucuya yönlenince kendiliğinden yeniden bağlanır (anahtarları kayıtla birlikte geri gelir).
- Bağlı sunucuların env dosyalarını ana sunucuda `$HANGAR_HOME/restore/servers/` altında saklar (600). Bir bağlı sunucu bağlandığında panel ona **eksik olanları** geri koyar (var olan dosyaya dokunmaz): eksik uygulama env dosyası `apps/<ad>/env`'e yazılır (uygulama panelden yeniden deploy edilince kullanılır); o sunucuda artık olmayan bir servis eski şifreleriyle boş olarak yeniden kurulur, verisi Yedekler'den o servisin yedeğiyle geri yüklenir (anahtar gerekir). Sunucu dosyaları aldıktan sonra ana sunucudaki kopyalar silinir.
- Bağlı sunucu da kaybolduysa: yeni makinede o sunucunun ekleme komutunu (aynı anahtarla; komut eklenirken bir kez gösterilir) çalıştırın, sunucu aynı kayıtla bağlanır ve yukarıdaki adım env dosyalarını geri koyar. Supabase projeleri Yedekler → "Yedekten geri yükle" ile istenen sunucuya döner.

## Görünüm: açık ve koyu tema

Panelin açık ve koyu teması var: hesap menüsünde (telefonda menüde) ve **Hesap → Görünüm**'de **Sistem / Açık / Koyu**. Sistem (varsayılan) cihazın açık/koyu ayarını izler ve o değişince hemen döner; seçim bu tarayıcıda saklanır (`localStorage`, `hangar-theme`), başka sekmelere de geçer. Tema sayfa çizilmeden önce uygulanır (`index.html`'deki küçük betik), açılışta yanıp sönmez; form öğeleri ve kaydırma çubukları da temaya uyar. Herkese açık durum sayfası (`/status`) her zaman ziyaretçinin sistem ayarını izler.

Renkler `apps/panel/src/index.css`'teki değişkenlerden gelir (`:root` koyu, `:root[data-theme='light']` açık): yüzey katmanları `--surface-0…4` (Tailwind: `bg-surface-2`), metin `--text` / `--text-strong` / `--muted`, vurgu `--accent` (dolgu, üstünde `--accent-ink`), `--accent-text` (yazı) ve `--accent-line` (çerçeve, çizgi), durum `--ok` / `--warn` / `--bad` (kutu içi yazı: `--bad-text`, `--warn-text`), perde `--overlay`, gölgeler `--shadow-*`, parlama `--glow-strength`, form `--input-bg`, seçili sekme `--tab-active-bg` / `--tab-active-text`, kod `--code-bg`, harita ve grafikler `--map-*`, `--gauge-*`, `--chart-*`. Yeni arayüzde sabit beyaz/siyah (`bg-white/…`, `text-white`, `#fff`) yerine bu değişkenler kullanılır; marka logoları kendi rengini korur. Açık temada yazı renkleri hem zemin hem beyaz kart üstünde en az 4.5:1 kontrastlıdır.

## Repo düzeni

```
apps/agent/                       provisioner: Docker erişimi olan tek süreç (unix socket API)
apps/server/                      panel API, Studio kapısı, MCP (Docker erişimi yok)
apps/panel/                       web arayüzü (React)
compose/, Dockerfile, hangar, install.sh   Hangar'ın kendi kurulumu
VERSION, CHANGELOG.md             Hangar'ın sürümü ve sürüm notları
host/nginx/                       BYO nginx: sertifika + vhost yardımcısı (systemd)
templates/supabase/upstream/      resmi supabase/docker kopyası (elle değiştirilmez)
templates/splinter/               Supabase linter SQL'i (get_advisors için)
templates/supabase/hangar.override.yml   Hangar'ın tek değişiklik katmanı
templates/services/               tek tıkla servis şablonları (compose.yml + service.json)
supabase-versions.yaml            test edilmiş Supabase sürüm seti
tools/age-keygen.mjs              yedek şifreleme anahtar çifti (kendi bilgisayarında çalıştır)
tools/dev-fake-agent.mjs          panel geliştirme için sahte agent (Docker gerekmez)
scripts/smoke.sh                  supabase-js ile uçtan uca test
scripts/sync-upstream.sh          resmi docker/ kurulumunu yeni bir sürüme günceller
scripts/release.sh                Hangar sürümü çıkarır: VERSION, CHANGELOG, commit, etiket (push etmez)
tests/e2e/                        smoke (auth, CRUD, RLS, realtime, storage) ve yük testi
docs/                             kurulum, yedekleme, felaket kurtarma, sürüm çıkarma
```

## Lisans ve atıf

Hangar, GNU Affero General Public License v3.0 (`AGPL-3.0-only`) ile lisanslıdır; bkz. [LICENSE](LICENSE). `templates/` altındaki üçüncü taraf dosyalar (Supabase docker kurulumu, Supabase CLI betikleri, splinter, Plausible CE) kendi lisanslarıyla gelir; atıflar ve ayrıntılar: [NOTICE](NOTICE).

Hangar, Supabase, Inc. ile bağlantılı değildir ve onun tarafından desteklenmez.
