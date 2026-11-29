# Silencer v0.2.2

Calc Pro, kurulabilir bir bilimsel hesap makinesi ve onaylı bağlantılar arasında bire bir mesajlaşma uygulamasıdır. Worker, mevcut `silencer-db` Cloudflare D1 veritabanını `DB` binding’i üzerinden kullanır.

## Kullanım

- Uygulama hesap makinesiyle açılır. Varsayılan `0+0=` giriş kodu, hesap ve sohbet ekranını açar. `0+1=` boş sohbet ekranını açar.
- Sohbet ayarlarında giriş kodlarını ve dili değiştirebilirsiniz. Bu tercihler aynı tarayıcı profili veya PWA kurulumu içinde saklanır.
- Hesap açarken 3–32 karakterlik benzersiz bir kod adı ve en fazla 128 karakterlik bir parola girin. Kod adları büyük-küçük harf duyarsızdır ve ayarlardan değiştirilebilir.
- Kod adıyla bağlantı isteği gönderin. Alıcı isteği onaylayınca iki taraf da sohbet edebilir. İsteği reddedebilir veya geri çekebilir, bağlantıyı silebilir ya da kişiyi engelleyebilirsiniz. Bağlantı silinince iki tarafın erişimi kapanır. Yeniden bağlantı onaylanırsa eski mesajlar tekrar görüntülenir.
- Android’de desteklenen tarayıcıdan PWA’yı kurun. iOS ve iPadOS 16.4 veya üstünde uygulamayı Ana Ekran’a ekleyin ve oradan açın. Bildirimleri her cihazda sohbet ayarlarından açın. Bildirimde yalnızca Calc Pro başlığı yer alır. Bildirime dokununca hesap makinesi açılır.

Mesajlar D1’de saklanır, açık sohbet yaklaşık iki saniyede bir yeni mesajları arar ve geçmişi sayfalar hâlinde yükler. Mesaj metni Worker tarafından okunabilir. Giriş kodları ekran seçer, mesaj erişimini ise oturum ve bağlantı izinleri denetler. Oturumlar 30 gün geçerlidir. Tarayıcı yalnızca hesap makinesi varlıklarını çevrimdışı önbelleğe alır.

## Yerel geliştirme ve test

```sh
npm ci
npm run check
npm test
test_state="$(mktemp -d)"
npx wrangler d1 execute DB --local --persist-to "$test_state" --file schema.sql
npm run dev -- --ip 127.0.0.1 --port 8787 --persist-to "$test_state"
```

Başka bir terminalde izolasyonlu yerel D1 üzerinde iki hesapla kayıt, onay ve mesajlaşma testini çalıştırın. Pakete erişim kontrolü, geçmiş sayfalama, istek reddi ve iptali, bağlantı silme, engelleme ve rate limit senaryoları da dahildir. Her tam koşu için yeni bir yerel veritabanı kullanın.

```sh
SILENCER_TEST_URL=http://127.0.0.1:8787 SILENCER_TEST_ADMIN_PASSWORD="$local_admin_password" npm run test:integration
```

## Cloudflare dağıtımı

Üretim dalı `main`, geliştirme dalı `feature/v0.2.0` olarak kullanılır. Başarılı testlerden sonra mevcut üretim D1 üzerinde yinelenebilir şemayı uygulayın, ardından `main` gönderimiyle başlayan Cloudflare dağıtımını izleyin.

```sh
npx wrangler d1 execute DB --remote --file schema.sql
curl --fail https://silencer.onurtekir.workers.dev/api/health
```

Sağlık yanıtında `ok: true` ve `version: "0.2.2"` beklenir. Sonraki PWA sürümlerinde `public/sw.js` içindeki önbellek adını değiştirin. Yeni uygulama kabuğu eksiksiz indirildikten sonra etkinleşir.

Push için Worker’a aynı P-256 VAPID anahtar çiftine ait `VAPID_PUBLIC_KEY` ve `VAPID_PRIVATE_KEY` ile geçerli bir `mailto:` veya HTTPS adresi olan `VAPID_SUBJECT` tanımlayın. Anahtarlar web-push biçiminde URL güvenli Base64 olmalıdır. Değerleri Wrangler secret veya Cloudflare panosundan girin. Yerel test için Git dışında kalan `.dev.vars` dosyası kullanılabilir.

```sh
npx wrangler secret put VAPID_PUBLIC_KEY --name silencer
npx wrangler secret put VAPID_PRIVATE_KEY --name silencer
npx wrangler secret put VAPID_SUBJECT --name silencer
```

Push aboneliği, izin verilmiş ve geçerli oturumu olan cihazlarla sınırlıdır. Ayarlar’daki **Test bildirimi**, uygulamayı arka plana almak için altı saniye verir. Üretim doğrulamasında iki ayrı tarayıcı profili veya cihaz kullanıp bağlantıyı onaylayın. Bir alıcı cihazda bildirimleri açın ve uygulama arka plandayken diğer hesaptan mesaj gönderin. iOS ve Android’de bildirimin yalnızca Calc Pro başlığını gösterdiğini ve dokununca hesap makinesinin açıldığını kontrol edin.

## v0.2.1 kullanıcı grupları ve fotoğraflar

- Hesap makinesinde `2208666132=` yönetim ekranını açar. Yönetici girişi için ayrı bir parola ve Worker tarafından doğrulanan 30 dakikalık oturum gerekir.
- Yönetici grup adı ve 6–64 karakterlik grup kodu oluşturur. Kullanıcı `0+0=` sonrasında bir kez kodu girer. Kod adları, arama ve bağlantı istekleri grup kapsamındadır. Ayarlardan farklı bir grup etkinleştirildiğinde uygulama o grubun hesabıyla yeniden giriş ister. Grup değişikliği hesapları veya konuşma geçmişini gruplar arasında taşımaz.
- Önceden kayıtlı hesaplar ve sohbetler mevcut hesaplar grubuna alınır. Önce yönetici panelinde bu gruba bir etkinleştirme kodu tanımlayın, ardından mevcut kullanıcılara verin. Kullanıcıların kod adları ve parolaları geçerli kalır.
- Sohbette yazma durumu ve son görülme saati gösterilir. Açık ve özel sessize alma, o görüşmeye ait push bildirimlerini durdurur. Açık mod diğer kişiye görünür. Özel mod yalnızca seçimi yapan kişiye görünür.
- Galeri ve kamera fotoğrafları uygulamada JPEG’e dönüştürülür. Worker, fotoğrafları D1’e AES-256-GCM ile şifreli kaydeder. Alınan dosya yalnızca yetkili oturumda açılır ve kullanıcı kaydetmeyi seçerse cihazın paylaşım veya indirme ekranı kullanılır.
- Yönetim paneli genel ve grup bazında üye, sohbet ve son 24 saatte gönderilen mesaj sayılarını gösterir. Grup kartından konuşmalara ve son mesaj saatine erişebilirsiniz.
- Etkinleştirme ekranı, yetkili yöneticilerin grup konuşmalarını inceleyebileceğini belirtir. Yönetici görüntülemeleri D1’de denetim kaydına yazılır ve sohbet üyelerine görüntüleme bildirimi gönderilmez.

Yayınlamadan önce, mevcut Worker üzerinde iki ek secret tanımlayın.

- `ADMIN_PASSWORD` için 10–256 karakterlik bir yönetici parolası kullanın.
- `PHOTO_KEY` için URL güvenli Base64 biçiminde, dolgusuz bir 32 baytlık rastgele anahtar kullanın. Anahtarı güvenli saklayın. Değiştirilirse eski fotoğrafları açmak için anahtar migrasyonu gerekir.

```sh
npx wrangler secret put ADMIN_PASSWORD --name silencer
npx wrangler secret put PHOTO_KEY --name silencer
```

Yerel entegrasyon testinde izole Worker’a aynı değişken adlarıyla bir test parolası ve bir test fotoğraf anahtarı verin. Test komutuna `SILENCER_TEST_ADMIN_PASSWORD` değerini de ekleyin.

Sohbette tek tik mesajın kaydedildiğini, çift tik alıcının uygulamasına ulaştığını, renkli çift tik sohbetin alıcı tarafından görüntülendiğini gösterir. İlk okunma zamanı kaydedilmişse tikin altında cihazın saat diliminde tarih ve 24 saatlik saat görünür. iPhone ve iPad’de **Fotoğrafı kaydet** görseli açar. Fotoğrafa basılı tutarak sistemin Fotoğraflara Kaydet seçeneğini kullanabilirsiniz. Diğer tarayıcılarda düğme JPEG indirmesini başlatır. Bildirim sesi cihazın bildirim izinlerine ve ses ayarlarına bağlıdır. Gerekirse uygulama ayarlarından bildirimleri yeniden bağlayabilirsiniz.

Sohbet başlığındaki **Mesajlarda ara** seçeneği, o sohbetin tüm metin geçmişinde arama yapar. Bir sonuca dokununca mesaj çevresindeki konuşmayla birlikte açılır.

Bildirimler mesajla birlikte D1 kuyruğuna kaydedilir. Worker hemen göndermeyi dener ve zamanlanmış işlem geçici hataları tekrar dener. Bildirim ayarları, son isteğin sağlayıcı tarafından kabul edilip edilmediğini gösterir. Üretim dağıtımında `schema.sql` içindeki kuyruk tablosu ve tetikleyicisini Worker’dan önce uygulayın.
