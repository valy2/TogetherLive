# TOGETHER LIVE — versiune reparată

## Cerințe
- Node.js 20 sau mai nou
- npm
- Hosting cu HTTPS pentru cameră/microfon când aplicația este accesată de pe internet

## Instalare
1. Descarcă și dezarhivează proiectul.
2. În directorul proiectului rulează `npm install`.
3. Copiază `.env.example` în `.env`.
4. În `.env`, setează `JWT_SECRET` cu un secret aleatoriu de minimum 32 de caractere, plus `ADMIN_EMAIL` și `ADMIN_PASSWORD`.
5. Rulează `npm start`.
6. Deschide `http://localhost:3000`.

La prima pornire se creează automat baza SQLite și camera principală. Contul administratorului se creează dacă e-mailul nu există; dacă există deja, rolul acelui cont este promovat la administrator.

## Verificare
Rulează `npm run check` pentru verificarea sintaxei JavaScript.

## Note importante
- Aplicația este un MVP: conturi, autentificare, camere, istoric de chat, chat live și video/audio WebRTC mesh pentru grupuri mici.
- Browserul cere HTTPS pentru acces la cameră și microfon, cu excepția `localhost`.
- STUN este configurat pentru testare. Pentru conexiuni fiabile prin rețele mobile/NAT restrictive, configurează un server TURN.
- Pentru camere mari este necesar un server media SFU (de exemplu LiveKit sau mediasoup); mesh-ul nu este potrivit pentru grupuri mari.
- Țara este declarată de utilizator la înregistrare; nu reprezintă verificare geografică reală.
- Înainte de lansare publică adaugă limitare de cereri, recuperare parolă, moderare/raportare, termeni și politică de confidențialitate, backup și monitorizare.
