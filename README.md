# QR Photo Event

## Pornire locală pe Windows

Proiectul folosește Python 3.13. Din folderul proiectului, în PowerShell:

```powershell
python -m venv .venv
& '.\.venv\Scripts\python.exe' -m pip install -r requirements.txt
```

Configurează local un fișier `.env` în folderul proiectului. `.env.example`
arată numele setărilor obligatorii, fără credențiale reale. `ADMIN_PASSWORD`
trebuie să fie o parolă unică de cel puțin 12 caractere. Fișierele `.env`,
`.venv` și credențialele Google sunt excluse din Git prin `.gitignore`.
`QR_ACCESS_SECRET` este un secret aleatoriu de cel puțin 32 de caractere,
păstrat doar în `.env` și în setările serverului unde rulează aplicația.
Schimbarea lui invalidează linkurile și codurile QR deja generate.

Rulează testele și apoi serverul:

```powershell
& '.\.venv\Scripts\python.exe' -m unittest discover -s tests -v
& '.\.venv\Scripts\python.exe' -m uvicorn main:app --host 127.0.0.1 --port 8000
```

Dacă ai Node.js instalat, testele pentru previzualizarea din browser se rulează
cu `node --test tests/test_preview_urls.mjs tests/test_mirrored_video.mjs tests/test_gallery_upload.mjs`.

La pornire, aplicația verifică prezența setărilor obligatorii și formatul
adresei Supabase. Acest control nu verifică încă accesul efectiv la Supabase
sau Google Drive. Oprește serverul cu `Ctrl+C`.

Uploadul acceptă imagini JPEG, PNG și WebP de cel mult 25 MB și video MP4 sau
WebM de cel mult 250 MB. Controlul actual al antetului video nu verifică dacă
întregul fișier poate fi redat.
Cererea completă de upload, inclusiv formularul, este limitată la 251 MB.
Serverul admite implicit cel mult 3 uploaduri simultane. Bugetul de ritm
pornește cu 30 de cereri și se reîncarcă apoi cu 120 de cereri pe minut.
Pe Render, limitele pot fi
configurate prin `UPLOAD_MAX_ACTIVE`, `UPLOADS_PER_MINUTE` și `UPLOAD_BURST`
(numere întregi pozitive). Cererile care depășesc limita primesc HTTP 429 și
`Retry-After`; invitații pot reîncerca manual, fără retransmitere automată.
La HTTP 429, interfața suspendă lotul și permite continuarea manuală după
termenul din `Retry-After`. Serverul indică 2 secunde când capacitatea este
ocupată sau timpul de refacere a cotei, în secunde, pentru limitarea de ritm.
Interfața acceptă și o dată HTTP standard. Dacă antetul lipsește ori este
invalid, așteptarea este de 2 secunde. Un termen expirat permite continuarea
imediată. Fișierele confirmate sunt excluse la continuarea lotului.
Limitele sunt globale pentru fiecare proces, fără identificare după IP sau
codul QR, astfel încât invitații de pe aceeași rețea nu împart o cotă personală.
Cu mai multe procese sau instanțe, fiecare aplică propriile limite; pentru o
cotă comună ar fi necesar un coordonator extern.

Serverul verifică rezoluția fotografiei înainte de decodarea completă. Limitele
sunt 50 MP pentru JPEG, 25 MP pentru PNG și 13 MP pentru WebP. Pentru JPEG se
aplică și un buget de 200 MiB pentru coeficienții decodorului și bufferul de
pixeli. Pragurile sunt conservatoare. Unele JPEG-uri 4:4:4 sau CMYK și unele
imagini de rezoluție mare pot primi HTTP 413 chiar dacă fișierul comprimat este
mic.
Răspunsurile 413 identifică motivul în antetul `X-Upload-Error`.
`upload_bytes_limit` indică limita fișierului sau a cererii.
`image_resolution_limit` indică limita de pixeli a formatului.
`jpeg_processing_limit` indică bugetul estimat al decodorului JPEG.
Răspunsul păstrează corpul existent.

Fiecare proces admite o singură procesare de imagine simultan. Dacă aceasta
este ocupată, o altă fotografie primește HTTP 429 cu `Retry-After: 2` și poate
fi retrimisă manual. Originalul este transmis către Drive cu aceiași octeți.
Miniatura și previzualizarea sunt generate și încărcate ca variante opționale.
Imaginea Docker setează `MALLOC_MMAP_THRESHOLD_=131072` la pornirea procesului.
Acest prag fix ajută glibc să returneze sistemului bufferele mari după fiecare
procesare, inclusiv când cererile succesive folosesc thread-uri diferite.
La 512 MiB, folosește un singur worker Uvicorn. Comanda din Dockerfile pornește
Uvicorn fără `--workers`, deci numărul efectiv este `WEB_CONCURRENCY` dacă
variabila există în mediul de rulare, cu valoarea implicită 1. Verifică
`WEB_CONCURRENCY` și eventualele suprascrieri ale comenzii înainte de deploy.

Serverul verifică formatul efectiv detectat de Pillow. Un fișier MPO declarat
`image/jpeg` primește HTTP 400. La imaginile animate, verificarea se limitează
la cadrul decodat pentru variante. Pentru PNG se aplică verificările făcute
de Pillow la deschidere și decodare. Variantele JPEG sunt RGB, iar originalul
își păstrează transparența.

Dacă salvarea rămâne neconfirmată, fișierul rămâne disponibil pe pagina
evenimentului. Folosește **Actualizează galeria** înainte de a reîncerca.
Refresh-ul cerut în timpul unei listări se execută după cererea activă.
Actualizarea afișează starea listei și păstrează posibilitatea de verificare
până la confirmarea sau eliminarea explicită a fișierului. Confirmarea
uploadului cere un `media.id` în forma UUID canonică pe care Supabase o
returnează pentru coloana PostgreSQL `public.media.id`.

Benchmarkul folosește imagini sintetice și înlocuiește apelurile către
Supabase și Drive. Pentru a-l rula în Linux cu limita de memorie folosită la
validare, construiește imaginea din repository și rulează:

```text
docker build -t qr-photo-bench .
docker run --rm --network none --memory 512m --memory-swap 512m --cpus 1 qr-photo-bench python benchmarks/image_upload_memory.py
```

Măsurătorile JSON conțin RSS de bază și RSS maxim pentru fiecare proces Linux,
timpii etapelor de procesare și codurile HTTP. Poți alege cazuri cu `--cases`,
numărul cererilor simultane cu `--workers` și repetările cu `--rounds`.

## Măsurători de performanță (H7.1)

Măsurătorile detaliate sunt dezactivate implicit. Pentru server, setează
`QR_PERF_MONITORING=1` în mediul de rulare și repornește serviciul; elimină
variabila sau seteaz-o la `0` pentru dezactivare. În PowerShell, pentru o
sesiune locală: `$env:QR_PERF_MONITORING = '1'`. Logurile `performance` sunt
JSON, cu durate în milisecunde și un `trace_id` aleatoriu. Nu includ nume de
fișiere, adrese, coduri de acces sau identificatori de eveniment. `upload_request`
măsoară cererea admisă de middleware; `photo_upload` măsoară doar endpointul.
Diferența lor include transferul către server, parsarea multipartului și alte
etape FastAPI, deci nu reprezintă exclusiv timpul de parsare. `thumbnail_prepare`
și `preview_prepare` se termină când răspunsul de streaming este construit;
`media_stream` măsoară separat consumarea fluxului și apelurile Drive.

Pentru miniaturi, `supabase_client` măsoară crearea clientului Supabase,
`media_lookup` interogarea înregistrării, `access_check` verificarea accesului,
`drive_client` pregătirea clientului Drive, `drive_metadata` obținerea dimensiunii
fișierului și `response_prepare` construcția răspunsului. Pentru materiale vechi
fără miniatură dedicată, serverul folosește `size_bytes` al originalului când
este disponibil; în acest caz nu apare `drive_metadata`. Lipsa unei etape nu
înseamnă că fișierul nu a fost citit: `media_stream` măsoară transferul separat.
Clientul Supabase este reutilizat în același thread de lucru FastAPI, inclusiv
conexiunile HTTP ale clientului PostgREST; fiecare thread își păstrează propriul
client. Prima cerere pe un thread nou îl creează în continuare.

În browser, adaugă `perf=1` la adresa evenimentului (`&perf=1` dacă adresa
conține deja `access`). În DevTools → Console, filtrează `qr_photo_perf`.
În Network → Timing poți compara trimiterea cererii, așteptarea răspunsului și
transferul imaginii. `gallery_first_thumbnail` este înregistrat după încărcarea
imaginii și la următorul cadru de animație, ca aproximare a afișării. Evenimentele
`upload_transfer` și `upload_after_transfer`
separă terminarea trimiterii XHR de răspunsul serverului; al doilea interval
include și rețeaua, nu doar procesarea backend. Elimină `perf=1` pentru a opri
măsurătorile din browser. Compară scenarii identice, cu server activ și după
inactivitate, pe Wi-Fi și pe date mobile. Nu copia adresa evenimentului sau
loguri generale care ar putea conține codul de acces.

Pentru verificarea manuală a consistenței unui singur eveniment, rulează
`python storage_consistency.py SLUG_EVENIMENT`. Scriptul citește înregistrările
Supabase și conținutul folderului Drive asociat, apoi raportează referințele
absente din foldere și fișierele fără referință. Nu modifică și nu șterge date.
Un fișier mutat în afara folderului sau adăugat manual poate apărea în raport;
verifică rezultatele înainte de orice intervenție.

Dacă serverul raportează un rezultat neclar la salvarea unui material,
verifică galeria și raportul de consistență înainte de a repeta uploadul.
Mesajul `media_insert_unconfirmed` din log indică ID-ul intern al
evenimentului și numele generat pentru original. La o creare neclară a unui
eveniment, reîncarcă lista Admin și verifică asocierea cu locația și folderul
Drive înainte de a repeta cererea. Un eveniment deja creat poate fi activat din
listă.

La ștergerea unui material din Admin, un fișier inaccesibil în Drive oprește
ștergerea referințelor Supabase, chiar dacă fișierul inaccesibil este doar o
miniatură sau un preview. Verifică permisiunile contului Drive și Coșul conform
mesajului afișat înainte de a reîncerca.

Codurile QR se descarcă din panoul Admin al serverului pe care va fi folosită
aplicația. Codul permanent al locației duce la evenimentul ei activ. Linkul
conține un cod de acces și poate fi distribuit mai departe de oricine îl are.
Pagina, galeria, fișierele și încărcarea verifică acel cod la fiecare cerere.
Linkurile vechi, fără cod de acces, nu mai funcționează și trebuie regenerate.
Pe Render, URL-urile absolute din codurile QR folosesc variabila furnizată de
platformă `RENDER_EXTERNAL_URL` (HTTPS). Local, se folosește adresa cererii.
Pornirea din `Dockerfile` dezactivează jurnalul automat al cererilor Uvicorn;
erorile aplicației rămân vizibile.

## Activarea atomică a evenimentelor

Endpointul Admin de activare folosește funcția PostgreSQL din
`20261029_ATOMIC_EVENT_ACTIVATION.sql`. Crearea unui eveniment îl salvează mai
întâi cu statusul `archived`, apoi folosește aceeași funcție pentru activare.
Dacă funcția PostgreSQL eșuează, evenimentul nou și folderul său rămân
disponibile pentru verificare, iar evenimentul activ anterior nu este arhivat.
Dacă răspunsul RPC se pierde după commit, rezultatul este neclar: reîncarcă
lista înainte de a încerca din nou.

**Migrarea este obligatorie înainte de publicarea backendului nou.** Nu este
aplicată automat. Constrângerea existentă `events_slug_unique UNIQUE (slug)`
rămâne neschimbată; migrarea nu creează un al doilea index pe `slug`.
Mai întâi, în SQL Editor Supabase, verifică schema reală
(`public.locations`: `id`, `slug`; `public.events`: `id`, `slug`, `location_id`,
`status`) și datele existente, folosind interogări numai de citire:

```sql
select table_name, column_name, data_type, udt_name
from information_schema.columns
where table_schema = 'public' and table_name in ('locations', 'events')
order by table_name, ordinal_position;

select indexname, indexdef from pg_indexes
where schemaname = 'public' and tablename = 'events';

select location_id, count(*) from public.events
where status = 'active' and location_id is not null
group by location_id having count(*) > 1;

select slug, count(*) from public.events
group by slug having count(*) > 1;

select e.id, e.slug from public.events e
left join public.locations l on l.id = e.location_id
where e.location_id is not null and l.id is null;
```

Dacă schema diferă sau oricare dintre interogările pentru duplicate ori
locații lipsă întoarce rânduri, oprește migrarea și revizuiește datele; scriptul
nu le corectează. Dacă există deja indexuri echivalente, revizuiește scriptul
înainte de aplicare pentru a evita indexuri redundante.

Într-o fereastră fără operații Admin de creare sau activare, aplică întregul
fișier SQL ca o singură tranzacție. Verifică apoi că funcția există și că
rolurile publice nu o pot executa:

```sql
select
  has_function_privilege('anon', 'public.activate_event_atomic(text,text)', 'EXECUTE') as anon_can_execute,
  has_function_privilege('authenticated', 'public.activate_event_atomic(text,text)', 'EXECUTE') as user_can_execute,
  has_function_privilege('service_role', 'public.activate_event_atomic(text,text)', 'EXECUTE') as service_can_execute;
```

Primele două valori trebuie să fie `false`, iar ultima `true`. Abia apoi
publică backendul. Nu activa evenimente prin vechea versiune a aplicației în
intervalul dintre migrare și deployment: vechea creare încă folosește două
apeluri Supabase separate. Indexul unic împiedică două evenimente active în
aceeași locație, iar funcția blochează doar rândul locației vizate, astfel că
activările din locații diferite pot continua independent.

Testele PostgreSQL locale din `tests/test_atomic_event_postgres.py` folosesc o
schemă minimă cu coloanele întâlnite în cod. Ele pornesc numai dacă există un
container `postgres:16-alpine` numit `qr-h6-pg-test`, fără rețea, porturi sau
volume conectate la gazdă. Creează și elimină baze de date temporare numai în
acel container. De exemplu, în PowerShell:

```powershell
docker run --rm --name qr-h6-pg-test --network none -e POSTGRES_PASSWORD=local-h6-only -d postgres:16-alpine
$env:H6_PG_CONTAINER = 'qr-h6-pg-test'
& '.\.venv\Scripts\python.exe' -m unittest discover -s tests -p test_atomic_event_postgres.py -v
Remove-Item Env:H6_PG_CONTAINER
docker stop qr-h6-pg-test
```

Aceste teste confirmă comportamentul în PostgreSQL, dar nu confirmă că schema
reală sau permisiunile proiectului Supabase sunt identice. Verificările de
mai sus rămân obligatorii înainte de aplicarea migrării.

## Reautorizarea Google Drive

Dacă fotografiile din galerie dau eroare și conexiunea Google raportează
`invalid_grant`, oprește Uvicorn cu `Ctrl+C`, apoi rulează local:

```powershell
& '.\.venv\Scripts\python.exe' reauthorize_drive.py
```

Se deschide autentificarea Google. Alege contul care deține fișierele din Drive.
Scriptul verifică accesul și salvează noul token numai în `.env`, apoi trebuie
repornit Uvicorn. Scriptul folosește temporar portul din `REDIRECT_URI`, de
aceea Uvicorn trebuie oprit. Dacă aplicația rulează și pe Render, variabila
`GOOGLE_DRIVE_TOKEN_JSON` de acolo trebuie actualizată separat. Vechile rute
`/auth/login` și `/auth/callback` nu mai sunt folosite.
