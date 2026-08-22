# Attendance, Task and Reward Register

Ek web app jo attendance, daily tasks (designation ke hisab se), leave
requests, aur reward points track karti hai — admin ke liye PIN login,
har employee ka apna login, aur roz khud-ba-khud Excel backup.

## Kya milta hai
- Admin login (PIN se) + har employee ka apna login (naam + PIN)
- Punch in / punch out, admin manual override (Present/Absent/Leave)
- Leave request aur admin approval
- **Designation ke hisab se daily tasks** — ek baar template bana do
  (jaise "Editor" ke liye "2 reels edit karo"), wo har din har Editor ke
  liye khud-ba-khud ban jaayega. Employee tick karke complete kar sakta hai.
- **Reward points** — task complete karne pe auto points milte hain, admin
  chahe to manually bhi points de/kaate sakta hai. Leaderboard bhi hai.
- **Roz khud-ba-khud Excel backup** (`backups/` folder mein `.xlsx` file,
  date ke naam se) — Employees, Attendance, Tasks, Leaves, Points, sab
  sheets mein. "Backup now" button se turant bhi le sakte ho.

## Local par chalana (testing/development)
1. Node.js install karo (agar nahi hai): https://nodejs.org (LTS version)
2. (Optional) `.env.example` ko copy karke `.env` bana lo, aur usme
   apni values daal do (jaise `ADMIN_PIN`, `MONGODB_URI` agar use karna
   ho). `.env` file automatically load ho jaati hai — `.gitignore` me
   already hai isliye GitHub par push nahi hogi.
3. Folder ke andar terminal khol ke:
   ```
   npm install
   npm start
   ```
4. Browser me `http://localhost:3000` kholo.

## Apne domain par public host karna

Server code already cloud-hosting ke liye taiyar hai (`PORT` env var,
`0.0.0.0` par bind, security headers, login rate-limiting sab lage hain).

### 1. Hosting provider choose karo
Node.js apps ke liye easy options: **Render.com**, **Railway.app**, ya
ek **VPS** (DigitalOcean/Hostinger). Render/Railway free ya cheap tier
me shuru karne ke liye sabse simple hain.

### 2. Deploy se pehle env variables set karo
Hosting provider ke dashboard me ye Environment Variables add karo
(`.env.example` file me bhi reference hai):

| Variable      | Value                              | Kyun |
|---------------|-------------------------------------|------|
| `ADMIN_PIN`   | apna khud ka 4-digit PIN (1234 nahi) | Pehli baar start hote hi ye admin PIN ban jaata hai |
| `NODE_ENV`    | `production`                        | Startup log aur warnings ke liye |
| `PUBLIC_URL`  | `https://apka-domain.com`           | Optional, sirf log me dikhta hai |

⚠️ `ADMIN_PIN` **deploy karne se pehle** set karo — agar `data/db.json`
already ban chuki hai to ye variable kaam nahi karega (kyunki PIN sirf
pehli baar set hoti hai). Fresh deploy pe pehle isse set karo.

### 3. Persistent storage attach karo
Ye app data ko ek file (`data/db.json`) me save karti hai, koi real
database nahi use karti. Zyadatar cloud platforms ka **free tier disk
temporary hota hai** — restart/redeploy pe data delete ho sakta hai.

Do options hain:

**Option A — MongoDB Atlas (recommended, free tier pe bhi kaam karta hai)**
Iske liye neeche "Never lose data (MongoDB Atlas)" section dekho — ye
best option hai kyunki Render/Railway ke free tier pe bhi data safe
rehta hai, koi paid disk nahi chahiye.

**Option B — Persistent Disk (paid plan chahiye hota hai)**
- Render: **"Add Disk"** feature se ek persistent volume attach karo,
  aur `DATA_DIR` env variable us mount path (jaise `/var/data`) pe set
  karo. `BACKUP_DIR` bhi similarly set kar sakte ho.
- Railway/VPS: similar tarah persistent volume ya disk mount karo.

Agar dono me se koi bhi setup nahi karoge, to koi bhi redeploy/restart pe
saara attendance data (employees, tasks, points, etc.) khatam ho jayega.

### 4. Deploy karo
Most platforms GitHub repo se auto-deploy karte hain:
1. Is project ko GitHub repo me push karo (`.gitignore` already `node_modules`,
   `data/`, `backups/` exclude karta hai).
2. Render/Railway me "New Web Service" → apna repo select karo.
3. Build command: `npm install`
4. Start command: `npm start` (ya `node server.js`)
5. Step 2 wale environment variables add karo, phir Deploy.

### 5. Apna domain jodo
1. Domain khareedo (Namecheap, GoDaddy, ya jahan se bhi).
2. Hosting provider (Render/Railway) me "Custom Domain" section me apna
   domain add karo — wo tumhe ek CNAME/A record dega.
3. Apne domain registrar ke DNS settings me wo record add karo.
4. Kuch minutes/hours me domain live ho jayega, saath me free HTTPS
   (SSL) bhi zyadatar platforms khud laga dete hain.

### Security checklist public hosting se pehle
- [ ] `ADMIN_PIN` env var set kiya (default `1234` nahi rehne diya)
- [ ] Data permanently save rehne ka intezaam kiya (MongoDB Atlas — neeche
      dekho — ya persistent disk)
- [ ] HTTPS enabled hai (custom domain lagate hi zyadatar platforms khud kar dete hain)
- [ ] Sab employees ko unka default PIN change karne bola (Profile tab se)
- [ ] `npm audit` me `xlsx` package ka ek known issue hai (no fix available
      upstream abhi) — ye sirf admin ke Excel-export feature me use hota
      hai, employee-facing routes me nahi, isliye risk limited hai, lekin
      is baat ka dhyaan rakhna.

---

## Never lose data (MongoDB Atlas)

Default setup me app data ek local file (`data/db.json`) me save hota
hai. Free hosting tiers pe ye file **restart/redeploy pe delete ho
jaati hai**. Isko permanently fix karne ke liye MongoDB Atlas use karo —
ek free cloud database jo Render/Railway ke free tier ke saath bhi kaam
karta hai (koi paid disk nahi chahiye).

Server code already MongoDB support kar raha hai — bas ek connection
string set karni hai.

### Step 1 — MongoDB Atlas account aur free cluster banao
1. https://www.mongodb.com/cloud/atlas/register par jaake free account
   banao.
2. "Build a Database" → **M0 Free** tier select karo → apne se paas wala
   region choose karo (jaise Mumbai) → "Create".
3. **Database user** banao: username/password set karo, in dono ko
   safe rakho (baad me connection string me lagega).
4. **Network Access** me "Add IP Address" → **"Allow access from
   anywhere"** (`0.0.0.0/0`) select karo. Ye zaroori hai kyunki Render/
   Railway ka IP fix nahi hota.

### Step 2 — Connection string copy karo
1. Atlas dashboard me apne cluster par "Connect" button dabao.
2. "Drivers" select karo, Node.js chuno.
3. Ek string milegi jaisi:
   ```
   mongodb+srv://username:<password>@cluster0.xxxxx.mongodb.net/?retryWrites=true&w=majority
   ```
4. `<password>` ki jagah apna actual password daal do (special
   characters hain to URL-encode karna pad sakta hai).

### Step 3 — Render/Railway me env variable set karo
Apni hosting service ke Environment Variables me ye add karo:

| Variable      | Value                                              |
|---------------|------------------------------------------------------|
| `MONGODB_URI` | Step 2 wali connection string (password bhara hua) |

Bas itna karne se agli baar server start hone par app khud MongoDB se
connect ho jayegi aur saara data (employees, attendance, tasks, points,
leaves, holidays, office location) wahin permanently save hoga —
restart/redeploy se koi farq nahi padega.

**Note:** `MONGODB_URI` set hote hi app file-based storage (`data/db.json`)
use karna band kar degi, MongoDB hi primary storage ban jayega. Agar
`MONGODB_URI` set nahi karoge, to app pehle jaisi file-based storage pe
hi chalti rahegi (LAN/local use ke liye bilkul theek hai).

## Zaroori baatein
- PIN-based login halka hai, bank-grade security nahi — chhoti team ke
  internal use ke liye theek hai.
- Admin ka default PIN `1234` hai (jab tak `ADMIN_PIN` env var se change
  na karo). App ke andar hi **Admin login → Profile tab** se apna naam
  aur PIN baad me bhi change kar sakte ho (current PIN daal ke).

## Office se hi punch in/out karwana (geofence)

Employees sirf tab hi punch in/out kar sakein jab wo office ke aas-paas
(jaise 50-100 meter) hon — ye feature already built-in hai, off by
default hai.

**Kaise on karo:**
1. Admin login karo → **Profile tab** → **"Office location"** card.
2. Office me khade ho ke **"Use my current location"** button dabao (ya
   Latitude/Longitude manually daalo — Google Maps pe office pe right-click
   karke coordinates copy kar sakte ho).
3. **"Allowed radius (meters)"** set karo — jaise `100`.
4. **"Save geofence"** dabao.

Ab se employees ko punch in/out karte waqt browser location permission
allow karni hogi, aur agar wo office se set kiye gaye radius se bahar
hain to punch reject ho jayega (kitne meter door hain wo bhi dikh jayega).

**Dhyaan rakhne wali baatein:**
- Browser location access sirf **HTTPS** (ya localhost) par kaam karta
  hai — plain HTTP domain par employees location dena hi nahi paayenge.
  Render/Railway jaise platforms custom domain pe khud HTTPS laga dete
  hain, isliye ye normally issue nahi hoga.
- GPS accuracy phone par kaafi achhi hoti hai (kuch meter), lekin laptop/
  desktop pe kam accurate ho sakti hai (WiFi-based location) — isliye
  radius zyada tight (jaise 20-30m) mat rakho, 100m+ safe hai.
- Ye ek helpful check hai, 100% foolproof nahi — koi chahe to apne phone
  ki location spoof kar sakta hai. Genuine team ke liye ye kaafi hai,
  lekin isko hi security ka aakhri bharosa mat banao.
- Geofence off karna ho to same card me **"Turn off geofence"** button
  dabao — phir se employees kahin se bhi punch kar sakenge (jaisa pehle
  tha).
