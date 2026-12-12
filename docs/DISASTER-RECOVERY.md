# Felaket kurtarma

Bir sunucu tamamen kaybolduğunda (disk bozuldu, hesap kapandı, makine silindi) her şeyi yedeklerden geri getirmenin adımları. İki senaryo var:

- **A. Ana sunucu kayboldu** (panel, Hangar kaydı ve oradaki projeler/servisler/uygulamalar): yeni sunucu + `./hangar restore-all`.
- **B. Katılmış bir sunucu kayboldu** (panel çalışıyor): panelden yeni katılma komutu + "Yedekten geri kur".

İkisi birden kaybolduysa önce A, sonra her katılmış sunucu için B.

Yedeklerin ne olduğu ve nasıl alındığı: [BACKUP.md](BACKUP.md).

## Önceden hazırla (sunucu varken)

Sunucu gidince panel de gider: aşağıdakiler **panelin dışında**, parola yöneticisinde dursun.

| Ne                                                                                | Nerede                                                      | Neden                                                         |
| --------------------------------------------------------------------------------- | ----------------------------------------------------------- | ------------------------------------------------------------- |
| Yedek deposu bilgileri: endpoint, bucket, bölge, access key ID, secret access key | Parola yöneticisi (Ayarlar → Yedekler'de girilenlerle aynı) | Yeni sunucu yedekleri buradan okur                            |
| Özel anahtar `hangar-backup.agekey` (`AGE-SECRET-KEY-1…`)                         | Parola yöneticisi, bilgisayar                               | Yedekler bununla açılır; kaybolursa **hiçbir yedek açılamaz** |
| DNS erişimi (ör. Cloudflare hesabı)                                               | —                                                           | Adresleri yeni IP'ye çevirmek için                            |
| Panel adresi (`HANGAR_PANEL_URL`) ve proxy modu (caddy / nginx)                   | Bu dosya ya da not                                          | Yeni sunucu aynı adresle kurulmalı                            |
| Son tatbikat raporu                                                               | Panel → Ayarlar → Yedekler → Geri dönüş tatbikatı           | Ne kadar süreceği, eksikler                                   |

**Geri dönüş tatbikatı** (Ayarlar → Yedekler) her şeyin son yedeğini ikinci bir sunucu olmadan, canlı hiçbir şeye dokunmadan açar ve denetler; raporu bu rehberin "ne kadar sürer" sorusunun cevabıdır. Ayda bir çalıştır (otomatik için: Yedek doğrulama'da anahtarı kaydet, tatbikatta "Her ay otomatik tatbikat"). Rapordaki uyarıları felaketten önce kapat:

- `hata: başarılı yedeği yok` / `yedekleme kapalı`: o proje ya da servis geri gelmez.
- `Hangar kaydı: yaş` 36 saatten eskiyse: "Hangar ayarlarını da yedekle" açık mı, gece yedekleri çalışıyor mu?
- `yedekte olmayanlar`: son kayıt yedeğinden sonra eklenenler; bir sonraki gece yedeğiyle düzelir (ya da "Tümünü şimdi yedekle").
- Uygulama `kaynak: yüklenen kod … yedekte yok`: yüklenen kod (Git'siz uygulama) son kayıt yedeğinde değil. Katılmış sunucudaysa o sunucu yedek sırasında bağlı değildi ya da kodu gönderemedi (yedek satırındaki uyarı sebebi yazar): bağlıyken **Tümünü şimdi yedekle**. Kodu 300 MB'ı aşan uygulamalar yedeklenmez; küçült ya da Git'e taşı.
- Uygulama `gizli dosyalar ... anahtarı yedekte yok`, `GitHub App bilgisi yedekte yok`: kayıt yedeği eksik; Hangar'ı güncelle ve yeniden yedekle.

## A. Ana sunucu kayboldu

Süre: tatbikat raporunda "Ana sunucu kaybolursa ~…" satırı (kurulum, DNS, verilerin indirilip açılması, Supabase yığınlarının başlaması, uygulamaların derlenmesi). Veri kaybı: son yedekten sonra yazılanlar (varsayılan günde bir; sıklık Ayarlar → Yedekler'de).

### 1. Yeni sunucu

- Linux (amd64 ya da arm64), Docker + Docker Compose 2.24+.
- Disk: projelerin ve servislerin açılmış boyutu + Supabase imajları (~6 GB) + pay. Tatbikat raporunda her öğenin yedek boyutu var; açılmış hali kabaca 4 katı.
- RAM: eski sunucuyla aynı ya da fazlası (proje başına ~1 GB, bkz. README).
- 80/443 açık (Cloudflare arkasındaysa yalnızca Cloudflare IP'lerine).
- DNS'i **henüz değiştirme**.

### 2. Hangar'ı kur (aynı panel adresi, aynı proxy modu)

```bash
git clone https://github.com/<sahip>/hangar.git && cd hangar
sudo HANGAR_PANEL_URL=https://hangar.example.com HANGAR_PROXY_MODE=caddy ./install.sh
```

Panel adresi eskisiyle aynı olmalı: katılmış sunucular, GitHub App webhook'ları ve oturumlar bu adrese bağlı. Kurulumun gösterdiği ilk yönetici bağlantısını **kullanma**: kullanıcılar yedekten gelir.

### 3. Her şeyi geri getir

```bash
sudo ./hangar restore-all     # aynı klasörde (Hangar'ın kaynak klasörü)
```

Sorar: depo bilgileri (secret ekranda görünmez) ve özel anahtar dosyasının yolu. Önce en yeni Hangar yedeğini indirip özetini gösterir (kaç kullanıcı, proje, servis, uygulama; yedeği olmayan projeler; katılmış sunucularda kalanlar) ve onay ister. Sonra sırayla:

1. Kayıt (kullanıcılar, 2 adımlı giriş, ayarlar, GitHub App, bildirim kanalları, şifre anahtarı), uygulamaların env dosyaları ve yüklenen kodları yerine konur.
2. Her Supabase projesi son yedeğinden **eski anahtarlarıyla** açılır (aynı adres, aynı anon/service anahtarları, kullanıcı şifreleri, dosyalar, Edge Functions).
3. Her servis eski şifreleriyle kurulur ve son yedeği yüklenir.
4. Her uygulama yeniden derlenir (Git'ten ya da yüklenen koddan), gizli dosyaları yazılır.

Her satır `[restore-all] project demo: ok from demo/2026-12-11/003015Z in 95s` biçiminde akar; sonunda `done: projects 5/5, services 3/3, apps 6/6 in 42 min`.

Etkileşimsiz:

```bash
sudo HANGAR_RESTORE_TARGET=/root/backup.env HANGAR_RESTORE_KEY=/root/hangar-backup.agekey HANGAR_YES=1 ./hangar restore-all
```

(`backup.env`: `BACKUP_S3_ENDPOINT=`, `BACKUP_S3_BUCKET=`, `BACKUP_S3_REGION=`, `BACKUP_S3_ACCESS_KEY_ID=`, `BACKUP_S3_SECRET_ACCESS_KEY=` satırları; eski sunucunun `config/backup.env` dosyası olduğu gibi de verilebilir.) Belirli bir yedekten: `--at 2026-12-10/003012Z`. İş bitince anahtar ve depo bilgisi sunucudan silinir (`restore/` altındaki geçici dosyalar).

**Prova.** Ana sunucunun kaybını yeni sunucu kiralamadan prova edebilirsin: geçici bir Docker-in-Docker makinesinde sıfırdan kurulum yap (`HANGAR_PROXY_MODE=none`), ardından `restore-all` çalıştır ve kaydı (kullanıcılar, projeler, uygulamalar, servisler, sunucular, gruplar, bildirim kanalları, adresler) canlıyla karşılaştır.

Kopyada prova yaparken, kayıt geri gelince çekirdek açılmadan önce bildirim kanallarını, zamanlanmış yedeklemeyi ve Cloudflare bağlantısını kapat. Yoksa kopya canlı depoya yedek yazar, Telegram'a uyarı gönderir ya da DNS'e dokunur.

### 4. DNS

- Panel adresini (`hangar.example.com`) ve wildcard kaydı (`*.example.com`, kullanıyorsan) yeni IP'ye çevir. Cloudflare'de proxy'li (turuncu) kalabilir.
- Ayarlar → Alan adları → DNS otomasyonu'nda Cloudflare bağlıysa Hangar'ın **kendi eklediği** kayıtlar yeni IP'ye kendiliğinden güncellenir (birkaç dakika içinde). Senin elle eklediğin kayıtlara dokunmaz: onları da çevir.
- Alan adları sayfasında "DNS bu sunucuyu göstermiyor" kalan her adres için gösterilen kaydı ekle.

### 5. Sertifikalar

DNS yeni sunucuyu gösterince Caddy (caddy modu) ya da `hangar-nginx-sync` (nginx modu) Let's Encrypt sertifikalarını kendisi alır; Alan adları sayfasında yeşile döner. Cloudflare "Always Use HTTPS" açıksa ve nginx modundaysan Cloudflare Origin sertifikasını yeniden kur (INSTALL.md → Cloudflare arkasında). Çok sayıda adres varsa Let's Encrypt'in haftalık sınırlarına (alan adı başına 50 sertifika) dikkat.

### 6. Katılmış sunucular

Kendiliğinden yeniden bağlanırlar (panel adresine bağlanırlar ve anahtarları kayıtta): DNS panel adresini yeni sunucuya çevirdikten sonra Ayarlar → Sunucular'da "bağlı" görünür. Oradaki projeler, servisler ve uygulamalar zaten çalışıyordur (yüklenen kodları da orada); eksik env dosyaları bağlanınca geri konur. Katılmış sunucu da kaybolduysa: B (onun uygulamalarının yüklenen kodu depoda, kayıt yedeklerinin yanında durur; geri kurma oradan alır).

### 7. Kontrol

- Eski hesabınla gir (2 adımlı giriş aynen çalışır).
- `/opt/hangar/hangar.env.from-backup` ile yeni `hangar.env`'i karşılaştır (ör. `HANGAR_DOMAIN_BLOCKLIST`, SMTP); farklı olanı kopyala, `./hangar update`.
- Projeler, Servisler, Uygulamalar listesinde her şey "Çalışıyor" mu? Hata olanın durum mesajı sebebi yazar.
- Bir uygulamanın ve bir Supabase projesinin adresini aç (MCP: `hangar_check_url`).
- Ayarlar → Yedekler → **Tümünü şimdi yedekle**, sonra **Tatbikatı başlat**: yeni sunucunun yedekleri de açılıyor mu?
- GitHub App webhook'ları panel adresine gider; adres aynıysa bir şey yapma.

## B. Katılmış bir sunucu kayboldu

Ana sunucu (panel) çalışıyor. Süre: tatbikat raporunda "<sunucu> kaybolursa ~…" satırı.

1. **Yeni makine**: Linux + Docker, disk ve RAM eskisi kadar.
2. Panel → Ayarlar → Yedekler → **Kaybolan sunucuyu geri kur** → sunucunun satırında **Yeni katılma komutu** → **Komut üret**. Aynı sunucu için yeni bir anahtar üretilir; eskisi hemen geçersiz olur (eski makine bir şekilde dönerse bağlanamaz). Komut bir kez gösterilir.
3. Komutu yeni makinede çalıştır (`curl -fsSL https://<panel>/api/nodes/install.sh | sudo sh -s -- hgn_…`). Birkaç dakika sonra satır "bağlı" olur; yedek deposu ayarları ana sunucudan kendiliğinden gelir.
4. **Yedekten geri kur** → özel anahtarı yapıştır → **Geri kur**. Sunucu boş olmalı (o projeler/servisler orada çalışıyorsa başlamaz). Sırayla:
   - en yeni Hangar yedeğinden bu sunucunun uygulama ve servis env dosyaları,
   - kodu yüklenerek kurulan (Git'siz) her uygulamanın en yeni yüklenen kodu (kayıt yedeklerinin yanından; anahtarla bu sunucuda çözülür),
   - her Supabase projesi son yedeğinden eski anahtarlarıyla,
   - her servis eski şifreleriyle + son yedeği,
   - her uygulama yeniden derlenir (Git'ten ya da geri konan koddan).
     Pencere ilerlemeyi satır satır gösterir; sonunda `done: projects 1/1, services 2/2, apps 3/3`. Anahtar yalnızca bu işlem için kullanılır, kaydedilmez.
5. **DNS**: o sunucudaki adresleri yeni makinenin IP'sine çevir (Alan adları → DNS otomasyonu'nda her sunucunun IP'si yazar; Cloudflare bağlıysa Hangar'ın eklediği kayıtlar kendiliğinden güncellenir).
6. **Sertifikalar**: A.5 ile aynı.
7. **Kontrol**: A.7'deki gibi. Günlükte `app …: no uploaded code in the backups` görünen uygulamanın kodu hiçbir kayıt yedeğinde yoktu (bu özellikten önceki yedekler ya da sunucu her yedekte bağlı değildi): kodu yeniden yükle (`app_write_files` ya da arşiv) ve deploy et.

**Prova.** Bu yolu yeni sunucu kiralamadan prova edebilirsin: katılmış sunucuyu ana sunucuda geçici bir Docker-in-Docker container'ı olarak kur (`docker run -d --privileged … docker:dind`, içinde `HANGAR_PROXY_MODE=none` ile katılma komutu), üzerine verili birkaç servis, bir Supabase projesi ve bir uygulama koy, yedekle. Container'ı diskleriyle sil, yeni boş bir container'ı yeni katılma komutuyla bağla ve **Yedekten geri kur**'u çalıştır; anahtar, satır ve dosya sayılarını karşılaştır. Bitince prova kaynaklarını, sunucuyu ve container'ı sil.

Dikkat: Hangar kaydının yedeğini ana süreç alır. Elle bir yedek komutu çalıştırırken çekirdek container'ında ayrı bir `node` süreci başlatma; o süreç katılmış sunuculara bağlı değildir ve eksik bir kayıt yedeği bırakır. Bunun yerine panelde **Tümünü şimdi yedekle**'yi kullan.

## Ne kadar sürer?

Tatbikat her öğeyi gerçekten indirir, çözer ve geçici container'a açar; süreleri ölçer. Rapordaki **Tahmini toplam geri yükleme süresi** her sunucu için:

- kurulum + DNS: ana sunucu ~30 dk, katılmış sunucu ~20 dk (yeni makine, Hangar, DNS yayılması),
- veri: ölçülen indirme + çözme + geri yükleme, artı Supabase projesi başına ~4 dk (yığının iki kez başlaması), servis başına ~1 dk,
- uygulamalar: her birinin son başarılı derleme süresi (bilinmiyorsa 3 dk).

Toplam, bütün sunucular birlikte kaybolursa geçen süredir; tek sunucu için o sunucunun satırına bak. Gerçek süre indirme hızına ve yeni sunucunun gücüne göre değişir; ilk kurulumda Docker imajlarının indirilmesi de eklenir.

## Sorun giderme

| Belirti                                       | Sebep / çözüm                                                                                                                                                                |
| --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `decryption failed (wrong private key?)`      | Yanlış anahtar. Anahtarın açık anahtarı (`age-keygen -y dosya`) Ayarlar → Yedekler'deki `age1…` ile aynı olmalı                                                              |
| `this Hangar already has … project(s)`        | Sunucu boş değil. Doğru sunucuda olduğundan eminsen `--force`                                                                                                                |
| `no Hangar backup (_hangar/…) in this bucket` | Kayıt yedeği hiç alınmamış ("Hangar ayarlarını da yedekle" kapalıydı). Projeler yine Projeler → Yedekten geri yükle ile tek tek açılabilir, ama kullanıcılar ve ayarlar elle |
| Bir proje `Felaket kurtarma başarısız`        | Durum mesajı sebebi yazar; disk/RAM yetmediyse yer açıp projeyi Yedekler → Geri yükle ile yeni bir kısa adla açabilirsin                                                     |
| Servis `yedeği yoktu, boş kuruldu`            | O servisin yedeği yoktu: veri yok, şifreler eski                                                                                                                             |
| Uygulama derlenemedi                          | Deploy logu; özel repo için GitHub App kurulumunun hâlâ geçerli olduğunu kontrol et                                                                                          |
| Tatbikat `Diskte yer yok`                     | Tatbikat en büyük yedek kadar yer + diskin %5'i (en az 2 GB) boş kalmazsa başlamaz; yer aç                                                                                   |
