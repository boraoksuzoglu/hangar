# Yedekleme ve geri yükleme

## Ne, nereye, nasıl

Her gece (varsayılan **00:30 UTC**, `HANGAR_BACKUP_TIME_UTC`) her proje için, S3 uyumlu depoya şu yola yazılır:

```
<proje>/<YYYY-AA-GG>/<SSddssZ>/
  db.dump.age       veritabanı (pg_dump -Fc)
  roles.sql.age     kullanıcının oluşturduğu Postgres rolleri (şifresiz)
  storage.tar.age   Storage dosyaları
  config.tar.age    .env + hangar.override.yml (anahtarlar, ayarlar)
  manifest.json     boyutlar, sürüm (şifresiz, secret yok)
_hangar/<tarih>/<saat>/
  hangar.tar.age    Hangar kaydı (kullanıcılar, projeler, token özetleri), ayar dosyaları,
                    uygulama/servis env dosyaları (katılmış sunucularınki dahil),
                    ana sunucudaki yüklenen kod (apps/<uygulama>/source)
  servers/<sunucu>/apps/<uygulama>/source.tar.age
                    katılmış sunucudaki yüklenen kod (o sunucu şifreleyip yükler)
  manifest.json     dosya adları (şifresiz, içerik yok)
```

- Şifreleme sunucuda **age** ile, bir **açık anahtara** yapılır. **Özel anahtar sunucuda yok**; sunucu ele geçirilse bile yedekler okunamaz.
- Sunucu hiçbir şey silmez ya da üzerine yazmaz (her yedek yeni bir klasör). Saklama süresini deponun **lifecycle** kuralı, silinmeye karşı korumayı **bucket lock** yönetir.
- Proje silinmeden önce otomatik son yedek alınır; yedek alınamazsa proje silinmez.
- Panel: proje → **Yedekler** (geçmiş, "Şimdi yedek al", "Geri yükle"). Hata olursa `HANGAR_BACKUP_PING_URL` (ör. healthchecks.io) `/fail` ile haber verir.

## Kurulum

1. **Anahtar çifti** (kendi bilgisayarında, sunucuda değil):
   ```bash
   node tools/age-keygen.mjs ~/hangar-backup.agekey
   ```
   Çıkan `age1…` açık anahtarı sunucuda `hangar.env` içine yaz: `HANGAR_BACKUP_AGE_RECIPIENT=age1…`. Özel anahtar dosyasını parola yöneticisine koy; geri yükleme için gerekir, kaybolursa yedekler açılamaz.
2. **Depo** (herhangi bir S3 uyumlu depo; örnek Cloudflare R2):
   - Bucket (ör. `my-backups`). R2'de AB jurisdiction seçilirse uç nokta `https://<ACCOUNT_ID>.eu.r2.cloudflarestorage.com` olur.
   - Lifecycle (saklama süresi) ve bucket lock (silinmeye karşı koruma) sürelerini kendin seç; lock süresi lifecycle süresinden kısa olmalı.
   - API token: **Object Read & Write**, sadece bu bucket.
3. Depo bilgilerini panelden gir: Ayarlar → Yedekler (test et, kaydet). Bilgiler sunucuda `config/backup.env` (600) dosyasına yazılır.

## Geri yükleme

Geri yükleme her zaman **yeni bir projeye** yapılır; asıl proje değişmez.

- **"Eski anahtarları koru"** (felaket kurtarma): uygulamalar aynı URL dışındaki her şeyle (anahtarlar, kullanıcı şifreleri, dosyalar) aynen çalışır. Kısa adı ve adresi eskisiyle aynı verirsen hiçbir istemci değişikliği gerekmez.
- Kapalıysa: yeni anahtarlar, verinin kopyası (test/klon için).

Panelden: proje → Yedekler → **Geri yükle…** ya da Projeler → **Yedekten geri yükle** (silinmiş projeler dahil). Özel anahtar sadece bu işlem için kullanılır, kaydedilmez.

Komut satırından (anahtar stdin'den gider, ekrana basılmaz):

```bash
ssh <sunucu> 'docker exec -i hangar-core-1 node apps/server/src/cli.ts backup restore admin <proje>/<tarih>/<saat>Z "Ad" <yeni-kisa-ad> --keep-keys' < ~/hangar-backup.agekey
```

## Bilinen sınırlar

- PITR yok; en fazla bir günlük veri kaybı (gerekirse "Şimdi yedek al").
- Sunucunun tamamen kaybı: [DISASTER-RECOVERY.md](DISASTER-RECOVERY.md) (ana sunucu için `./hangar restore-all`, katılmış sunucu için panelden "Kaybolan sunucuyu geri kur").
- Kodu yüklenerek kurulan (Git'siz) uygulamaların kodu Hangar kaydı yedeğiyle birlikte alınır: ana sunucudakiler arşivin içinde, katılmış sunucudakiler yanında (`servers/<sunucu>/apps/<uygulama>/source.tar.age`; kod panel bağlantısından geçmez, o sunucu kendisi şifreleyip yükler). Uygulama başına sınır 300 MB (açılmış hali). Yedek sırasında bağlı olmayan sunucunun kodu ve sınırı aşan kod o yedekte olmaz: yedek "alındı, eksik" olur, bildirim hangisi olduğunu yazar; geri kurmada daha eski bir yedekteki kod kullanılır.

## Geri dönüş tatbikatı

Ayarlar → Yedekler → **Geri dönüş tatbikatı**: her şeyin son yedeği, ikinci bir sunucu olmadan ve canlı hiçbir şeye dokunmadan açılır ve denetlenir:

- **Hangar kaydı**: indirilir, çözülür, açılır (bütünlük denetimi); canlı kayıtla karşılaştırılır (kullanıcı, proje, uygulama, servis, grup, adres, kanal sayıları, şema sürümü, yaşı); yedekten sonra eklenenler uyarı olarak çıkar.
- **Supabase projeleri**: veritabanı geçici bir Postgres'e açılır; satır sayıları yedek alınırken sayılanla (birebir) ve canlıyla (en büyük 10 tablo; büyük düşüş uyarı) karşılaştırılır; Storage dosyaları açılıp sayılır; ayar arşivinde `.env` aranır.
- **Servisler**: Postgres `pg_restore`, MongoDB `mongorestore`, Redis RDB geçici bir Redis'e yüklenir (anahtar sayısı canlıyla karşılaştırılır), birim arşivleri (Uptime Kuma, Plausible) açılır.
- **Uygulamalar** (veri yedeği yok): yeniden kurmak için gerekenler kayıt yedeğinde mi: Git deposu ya da yüklenen kod (katılmış sunucudakiler kayıt yedeğinin yanında), env dosyası, gizli dosyaların şifre anahtarı, GitHub App, adresler.
- Katılmış sunuculardaki öğeler o sunucuda açılır (o anda bağlı değilse ana sunucuda, canlı karşılaştırmasız).

Her öğenin indirme, çözme ve geri yükleme süresi ölçülür; rapor **tahmini toplam geri yükleme süresini** (sunucu başına) verir. Güvenlik: geçici container'lar ağsız ve portsuz, bellek/CPU sınırlı, `hangar-drill-<id>-…` adlı ve etiketli; her öğeden sonra ve agent başlarken silinir; disk yetmeyecekse başlamaz; aynı anda tek tatbikat (doğrulamayla da birlikte çalışmaz); iptal edilebilir. Anahtar doğrulamadaki gibi: bu çalıştırma için yapıştırılır (kaydedilmez, kayıtlara yazılmaz) ya da haftalık doğrulama için kayıtlı anahtar kullanılır. Aylık otomatik çalıştırma (ayın ilk pazarı) yalnızca kayıtlı anahtarla açılır; hata olursa yedek bildirim kanallarına gider. Son 10 rapor saklanır. MCP: `hangar_restore_drill` (yönetici; rapor, kayıtlı anahtarla başlat, iptal).
