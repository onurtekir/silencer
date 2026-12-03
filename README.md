# Silencer v0.3.0

Calc Pro, kurulabilir bir bilimsel hesap makinesi ve bire bir mesajlaşma uygulamasıdır. Worker, mevcut `silencer-db` Cloudflare D1 veritabanına `DB` binding’iyle bağlanır.

## Uygulama

- Varsayılan `0+0=` giriş kodu, ilk kullanımda kayıt ekranını açar. Mevcut hesabınızla giriş de yapabilirsiniz. Kullanıcı adı 3–32 karakterden oluşur ve büyük-küçük harf farkı gözetilmeden benzersizdir. Parola boş bırakılamaz ve en fazla 128 karakter olabilir.
- **Rehber** ekranındaki büyüteçten kullanıcı adıyla arayıp bağlantı isteği gönderin. Alıcı isteği **Bağlantı istekleri** ekranında kabul veya reddeder. Kabul edilen kişiler rehbere ve sohbet listesine eklenir. Gönderen, bekleyen isteği geri çekebilir.
- Mesaja basılı tutmak, sağ tıklamak veya odaktayken Enter’a basmak silme seçeneklerini açar. **Benden sil** mesajı yalnızca kendi hesabınızda gizler. Kendi gönderdiğiniz bir mesajı **Herkesten sil** ile iki taraftan silebilirsiniz.
- `0+1=` tarihli, başlıklı notlar oluşturabileceğiniz günlüğü açar. Notlar bu tarayıcı profilinde veya PWA kurulumunda saklanır. Notları düzenleyebilir ve silebilirsiniz.
- Sohbet açıldığında en yeni 50 mesaj yüklenir. Listenin başına doğru kaydırdıkça önceki 50 mesaj sunucudan alınır ve okuma konumu korunur. Mesaj araması tüm metin geçmişini sunucuda tarar. Sohbetler yeni mesaj geldiğinde son mesaja kayar. Tek tik gönderildi, çift tik ulaştı, renkli çift tik okundu anlamına gelir. Okunma zamanı varsa cihazın saat diliminde 24 saat biçiminde gösterilir.
- Sohbette ataç düğmesinden kamera, galeri, konum veya sesli mesaj seçilebilir. Ses kaydı en fazla 2 dakikadır (1,25 MiB sınırıyla) ve gönderilmeden önce dinlenebilir. Fotoğraf ve ses dosyaları D1’de AES-256-GCM ile şifrelenir. Sohbet geçmişi sunucudan alınır. iOS’ta kaydetme ekranındaki görsele basılı tutarak Fotoğraflar’a ekleyebilirsiniz. Diğer tarayıcılarda kaydetme JPEG indirmesini başlatır.
- iOS ve iPadOS 16.4 veya üstünde bildirimleri kullanmak için uygulamayı Ana Ekran’a ekleyip oradan açın. **Test bildirimi** arka plana geçmek için altı saniye verir. Bildirimde yalnızca Calc Pro başlığı yer alır. Sağlayıcı geçici hata verirse zamanlanmış Worker tekrar dener.

## Yönetim

`2208666132=` ile yönetim ekranını açın ve Worker’da tanımlı yönetici parolasıyla giriş yapın. Kullanıcıları kullanıcı adına göre arayabilirsiniz. Bir kullanıcı seçildiğinde konuşmaları son mesajdan eskiye doğru gösterilir. Satırdaki **okunmamış / toplam** bilgisi, seçilen kullanıcının okumadığı gelen mesaj sayısını ve iki tarafın toplam mesaj sayısını gösterir. Son mesajın tarihi ve saati saniye hassasiyetindedir. Yönetici incelemeleri denetim kaydına yazılır.

## Yerel geliştirme

```sh
npm ci
npm run check
npm test
test_state="$(mktemp -d)"
npx wrangler d1 execute DB --local --persist-to "$test_state" --file schema.sql
npm run dev -- --ip 127.0.0.1 --port 8787 --persist-to "$test_state"
```

Yerel entegrasyon için izole Worker’a `ADMIN_PASSWORD` ve `PHOTO_KEY` test değerlerini verin. Yönetici parolasını test komutuna da geçirin. Üretim değerleri Cloudflare secret olarak saklanır. `PHOTO_KEY`, URL güvenli Base64 biçiminde 32 baytlık bir anahtardır. Web Push için `VAPID_PUBLIC_KEY`, `VAPID_PRIVATE_KEY` ve `VAPID_SUBJECT` kullanılır.

```sh
SILENCER_TEST_URL=http://127.0.0.1:8787 SILENCER_TEST_ADMIN_PASSWORD="$local_admin_password" npm run test:integration
```

## Mevcut veritabanından geçiş

Üretim veritabanının D1 geri yükleme noktasını alın. Mevcut gruplu veritabanında önce yeni şemayı ve isim migrasyonunu uygulayın. Kullanıcı kimlikleri, parolalar, bağlantılar ve konuşmalar korunur. Aynı kullanıcı adı birden fazla grupta varsa ilk kayıt adı korur. Diğer hesaplara `migrated-<numara>` biçiminde benzersiz ad verilir. Bu ad da kullanımdaysa sayısal ek eklenir. Yeni adlar yönetim ekranında görülebilir ve kullanıcı girişten sonra adını değiştirebilir.

```sh
npx wrangler d1 execute DB --remote --file schema.sql
npx wrangler d1 execute DB --remote --file migrations/v030-account-names.sql
```

`main` gönderimiyle Cloudflare dağıtımı tamamlandığında `/api/health` yanıtında `version: "0.3.0"` değerini ve mevcut bir hesabın girişini doğrulayın. Eski sürümden yeni hesap oluşturma ihtimaline karşı doğrulamadan önce ad migrasyonunu bir kez daha uygulayabilirsiniz. Sonrasında eski grup kayıtlarının kaldırılması için `migrations/v030-drop-groups.sql` dosyasını uygulayın. Temiz bir veritabanında `schema.sql` yeterlidir.

## Ekli mesajlar için şema

Bu güncellemeyi dağıtmadan önce mevcut üretim D1 veritabanına güncel `schema.sql` dosyasını uygulayın.

## Alan adı

Mevcut adres `silencer.onurtekir.workers.dev`. Cloudflare’da yalnızca bu uygulamaya özel bir alan adı bağlanabilir. `workers.dev` hesabının alt alan adını değiştirmek ise o hesaptaki diğer Worker adreslerini de etkiler. Yeni adres farklı bir tarayıcı kaynağı olduğundan kullanıcıların yeniden giriş yapması ve bildirimlere yeniden izin vermesi gerekir. Cihazda saklanan günlük notları eski adreste kalır.

Android geri tuşu açık uygulamanın gezinme geçmişini kullanır. Uygulama gizlendiğinde sohbet ve yönetim ekranları bellekten ve görünümden temizlenir. Konumlar Android’de sistem harita işleyicisine, iOS’ta Apple Haritalar bağlantısına açılır.
