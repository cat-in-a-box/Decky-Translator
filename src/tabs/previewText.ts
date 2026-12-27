// src/tabs/previewText.ts - The game frames of the Look preview and their text in every language one can translate to

import witcher from "../../assets/preview-witcher.jpg";
import witcherPl from "../../assets/preview-witcher-pl.jpg";
import animalCrossing from "../../assets/preview-animal-crossing.jpg";
import takeAll from "../../assets/preview-take-all.jpg";
import corner from "../../assets/preview-corner.jpg";
import type { TextRegion } from "../TextRecognizer";

export type PreviewFrame = 'witcher' | 'witcherPl' | 'animalCrossing' | 'takeAll' | 'corner';
export const FRAME_URLS: Record<PreviewFrame, string> = { witcher, witcherPl, animalCrossing, takeAll, corner };

// Quest note, place name, task on the right, Ciri's line.
const WITCHER: Record<string, [string, string, string, string]> = {
    ar: ["تم تحديث المهمة!", "كاير مورهين", "امشِ مع سيري على طول الأسوار إلى الفناء السفلي.", "سيري: سأكون أول من ينزل!"],
    bs: ["ZADATAK AŽURIRAN!", "KAER MORHEN", "Prošetaj sa Ciri duž zidina do donjeg dvorišta.", "Ciri: Ja ću prva sići dolje!"],
    bg: ["ЗАДАЧАТА Е ОБНОВЕНА!", "КАЕР МОРХЕН", "Разходи се с Цири покрай стените до долния двор.", "Цири: Аз ще сляза първа!"],
    "zh-CN": ["任务已更新！", "凯尔·莫罕", "和希里沿着城墙走到下层庭院。", "希里：我会第一个下去！"],
    "zh-TW": ["任務已更新！", "凱爾·莫罕", "和希里沿著城牆走到下層庭院。", "希里：我會第一個下去！"],
    hr: ["ZADATAK AŽURIRAN!", "KAER MORHEN", "Prošetaj s Ciri uz zidine do donjeg dvorišta.", "Ciri: Ja ću prva sići dolje!"],
    cs: ["ÚKOL AKTUALIZOVÁN!", "KAER MORHEN", "Projdi se s Ciri podél hradeb na dolní nádvoří.", "Ciri: Já budu dole jako první!"],
    da: ["OPGAVE OPDATERET!", "KAER MORHEN", "Gå med Ciri langs murene til den nederste gård.", "Ciri: Jeg er den første, der er nede!"],
    nl: ["MISSIE BIJGEWERKT!", "KAER MORHEN", "Loop met Ciri langs de muren naar de lagere binnenplaats.", "Ciri: Ik ben als eerste beneden!"],
    en: ["QUEST UPDATED!", "KAER MORHEN", "Walk with Ciri along the walls to the lower courtyard.", "Ciri: I'll be the first one down!"],
    fi: ["TEHTÄVÄ PÄIVITETTY!", "KAER MORHEN", "Kävele Cirin kanssa muureja pitkin alapihalle.", "Ciri: Minä olen ensimmäisenä alhaalla!"],
    fr: ["QUÊTE MISE À JOUR !", "KAER MORHEN", "Marchez avec Ciri le long des remparts jusqu'à la cour inférieure.", "Ciri : Je serai la première en bas !"],
    de: ["QUEST AKTUALISIERT!", "KAER MORHEN", "Lauf mit Ciri die Mauern entlang bis zum unteren Burghof.", "Ciri: Ich bin als Erste unten angekommen!"],
    el: ["Η ΑΠΟΣΤΟΛΗ ΕΝΗΜΕΡΩΘΗΚΕ!", "ΚΑΕΡ ΜΟΡΧΕΝ", "Περπάτα με τη Σίρι κατά μήκος των τειχών ως την κάτω αυλή.", "Σίρι: Θα είμαι η πρώτη κάτω!"],
    he: ["המשימה עודכנה!", "קאר מורהן", "לך עם סירי לאורך החומות אל החצר התחתונה.", "סירי: אני אהיה הראשונה למטה!"],
    hi: ["क्वेस्ट अपडेट हुई!", "केर मोरहेन", "सिरी के साथ दीवारों के किनारे निचले आँगन तक चलो।", "सिरी: मैं सबसे पहले नीचे पहुँचूँगी!"],
    hu: ["KÜLDETÉS FRISSÍTVE!", "KAER MORHEN", "Sétálj Cirivel a falak mentén az alsó udvarba.", "Ciri: Én érek le elsőként!"],
    id: ["MISI DIPERBARUI!", "KAER MORHEN", "Berjalanlah bersama Ciri menyusuri tembok ke halaman bawah.", "Ciri: Aku yang akan turun duluan!"],
    it: ["MISSIONE AGGIORNATA!", "KAER MORHEN", "Cammina con Ciri lungo le mura fino al cortile inferiore.", "Ciri: Sarò la prima ad arrivare giù!"],
    ja: ["クエスト更新！", "ケィア・モルヘン", "シリと一緒に城壁沿いを下の中庭まで歩く。", "シリ：私が先に下りるからね！"],
    ko: ["퀘스트 업데이트!", "케어 모헨", "시리와 함께 성벽을 따라 아래 안뜰까지 걸어가기.", "시리: 내가 먼저 내려갈 거야!"],
    no: ["OPPDRAG OPPDATERT!", "KAER MORHEN", "Gå med Ciri langs murene til den nedre gårdsplassen.", "Ciri: Jeg er den første som er nede!"],
    pl: ["ZADANIE ZAKTUALIZOWANE!", "KAER MORHEN", "Przejdź z Ciri wzdłuż murów na dolny dziedziniec.", "Ciri: Będę na dole pierwsza!"],
    pt: ["MISSÃO ATUALIZADA!", "KAER MORHEN", "Caminhe com Ciri ao longo das muralhas até o pátio inferior.", "Ciri: Vou ser a primeira a descer!"],
    ro: ["MISIUNE ACTUALIZATĂ!", "KAER MORHEN", "Mergi cu Ciri de-a lungul zidurilor până în curtea de jos.", "Ciri: Eu voi coborî prima!"],
    ru: ["ЗАДАНИЕ ОБНОВЛЕНО!", "КАЭР МОРХЕН", "Прогуляйтесь с Цири вдоль стен до нижнего двора.", "Цири: Я спущусь первой!"],
    es: ["¡MISIÓN ACTUALIZADA!", "KAER MORHEN", "Camina con Ciri a lo largo de las murallas hasta el patio inferior.", "Ciri: ¡Seré la primera en bajar!"],
    sv: ["UPPDRAG UPPDATERAT!", "KAER MORHEN", "Gå med Ciri längs murarna till den nedre borggården.", "Ciri: Jag är först nere!"],
    th: ["อัปเดตภารกิจแล้ว!", "แคร์ มอร์เฮน", "เดินไปกับซิริตามแนวกำแพงไปยังลานด้านล่าง", "ซิริ: ฉันจะลงไปถึงก่อน!"],
    tr: ["GÖREV GÜNCELLENDİ!", "KAER MORHEN", "Ciri ile surlar boyunca aşağı avluya yürü.", "Ciri: Aşağıya ilk ben ineceğim!"],
    uk: ["ЗАВДАННЯ ОНОВЛЕНО!", "КАЕР МОРХЕН", "Пройдися з Цірі вздовж стін до нижнього двору.", "Цірі: Я спущуся першою!"],
    vi: ["NHIỆM VỤ ĐÃ CẬP NHẬT!", "KAER MORHEN", "Đi cùng Ciri dọc theo tường thành xuống sân dưới.", "Ciri: Tôi sẽ xuống trước tiên!"],
};

// Quest title, objective, next step, then the controls list and a damage number.
const WITCHER_PL: Record<string, string[]> = {
    ar: ["البحث عن الكنز: عتاد مدرسة الغريفين", "اعثر على جميع مخططات عتاد مدرسة الغريفين. 5/6", "فتّش حصن البارونيت.", "السيف الفولاذي", "هجوم سريع", "هجوم قوي", "مراوغة", "إلقاء علامة", "ضرر حرج"],
    bs: ["Potraga za blagom: oprema škole Grifona", "Pronađi sve nacrte opreme škole Grifona. 5/6", "Pretraži baronetovu utvrdu.", "Čelični mač", "Brzi napad", "Snažan napad", "Izmicanje", "Baci znak", "Kritična šteta"],
    bg: ["Търсене на съкровища: снаряжението на школата на Грифона", "Намери всички чертежи на снаряжението на школата на Грифона. 5/6", "Претърси крепостта на баронета.", "Стоманен меч", "Бърза атака", "Силна атака", "Отскок", "Използвай Знак", "Критична щета"],
    "zh-CN": ["寻宝：狮鹫学派装备", "找到所有狮鹫学派装备的图纸。5/6", "搜查从男爵的要塞。", "钢剑", "快速攻击", "重击", "闪避", "施放法印", "暴击伤害"],
    "zh-TW": ["尋寶：獅鷲學派裝備", "找到所有獅鷲學派裝備的圖紙。5/6", "搜查從男爵的要塞。", "鋼劍", "快速攻擊", "重擊", "閃避", "施放法印", "暴擊傷害"],
    hr: ["Potraga za blagom: oprema škole Grifona", "Pronađi sve nacrte opreme škole Grifona. 5/6", "Pretraži baronetovu utvrdu.", "Čelični mač", "Brzi napad", "Snažni napad", "Izmicanje", "Baci znak", "Kritična šteta"],
    cs: ["Hledání pokladu: výstroj školy Gryfa", "Najdi všechny nákresy výstroje školy Gryfa. 5/6", "Prohledej baronetovu tvrz.", "Ocelový meč", "Rychlý útok", "Silný útok", "Úhyb", "Seslat znamení", "Kritické poškození"],
    da: ["Skattejagt: Griffin-skolens udstyr", "Find alle tegningerne til Griffin-skolens udstyr. 5/6", "Gennemsøg baronettens borg.", "Stålsværd", "Hurtigt angreb", "Kraftigt angreb", "Undvig", "Kast tegn", "Kritisk skade"],
    nl: ["Speurtocht: uitrusting van de Griffioenschool", "Vind alle ontwerpen voor de uitrusting van de Griffioenschool. 5/6", "Doorzoek de burcht van de baronet.", "Stalen zwaard", "Snelle aanval", "Sterke aanval", "Ontwijken", "Teken gebruiken", "Kritieke schade"],
    en: ["Scavenger Hunt: Griffin School Gear", "Find all the diagrams for Griffin School gear. 5/6", "Search the baronet's keep.", "Steel sword", "Fast attack", "Strong attack", "Dodge", "Cast Sign", "Critical damage"],
    fi: ["Aarteenetsintä: Griffinikoulun varusteet", "Löydä kaikki Griffinikoulun varusteiden piirustukset. 5/6", "Tutki baronetin linnake.", "Teräsmiekka", "Nopea hyökkäys", "Voimakas hyökkäys", "Väistö", "Käytä merkkiä", "Kriittinen vahinko"],
    fr: ["Chasse au trésor : équipement de l'école du Griffon", "Trouvez tous les schémas de l'équipement de l'école du Griffon. 5/6", "Fouillez le donjon du baronnet.", "Épée en acier", "Attaque rapide", "Attaque puissante", "Esquive", "Lancer un Signe", "Dégâts critiques"],
    de: ["Schatzsuche: Greifenschul-Ausrüstung", "Finde alle Diagramme der Greifenschul-Ausrüstung. 5/6", "Durchsuche die Festung des Baronets.", "Stahlschwert", "Schneller Angriff", "Starker Angriff", "Ausweichen", "Zeichen wirken", "Kritischer Schaden"],
    el: ["Κυνήγι θησαυρού: εξοπλισμός της σχολής του Γρύπα", "Βρες όλα τα σχέδια του εξοπλισμού της σχολής του Γρύπα. 5/6", "Ψάξε το φρούριο του βαρονέτου.", "Ατσάλινο σπαθί", "Γρήγορη επίθεση", "Δυνατή επίθεση", "Αποφυγή", "Χρήση Σημείου", "Κρίσιμη ζημιά"],
    he: ["ציד אוצרות: ציוד אסכולת הגריפון", "מצא את כל השרטוטים של ציוד אסכולת הגריפון. 5/6", "חפש במצודת הברונט.", "חרב פלדה", "התקפה מהירה", "התקפה חזקה", "התחמקות", "הטלת אות", "נזק קריטי"],
    hi: ["खज़ाने की खोज: ग्रिफ़िन स्कूल का साज़ो-सामान", "ग्रिफ़िन स्कूल के साज़ो-सामान के सभी नक्शे ढूँढो। 5/6", "बैरोनेट का क़िला छान मारो।", "स्टील की तलवार", "तेज़ हमला", "ज़ोरदार हमला", "बचाव", "चिह्न चलाओ", "गंभीर क्षति"],
    hu: ["Kincsvadászat: a Griff-iskola felszerelése", "Találd meg a Griff-iskola felszerelésének összes tervrajzát. 5/6", "Kutasd át a baronet erődjét.", "Acélkard", "Gyors támadás", "Erős támadás", "Kitérés", "Jel használata", "Kritikus sebzés"],
    id: ["Perburuan Harta: Perlengkapan Sekolah Griffin", "Temukan semua cetak biru perlengkapan Sekolah Griffin. 5/6", "Geledah benteng sang baronet.", "Pedang baja", "Serangan cepat", "Serangan kuat", "Menghindar", "Gunakan Tanda", "Kerusakan kritis"],
    it: ["Caccia al tesoro: equipaggiamento della Scuola del Grifone", "Trova tutti i progetti dell'equipaggiamento della Scuola del Grifone. 5/6", "Perquisisci la fortezza del baronetto.", "Spada d'acciaio", "Attacco veloce", "Attacco potente", "Schivata", "Lancia Segno", "Danno critico"],
    ja: ["宝探し：グリフィン流派の装備", "グリフィン流派の装備の設計図をすべて見つける。5/6", "準男爵の砦を探索する。", "スチールソード", "通常攻撃", "強攻撃", "回避", "印を結ぶ", "クリティカルダメージ"],
    ko: ["보물찾기: 그리핀 교단 장비", "그리핀 교단 장비의 도면을 모두 찾아라. 5/6", "준남작의 요새를 뒤져라.", "강철 검", "빠른 공격", "강한 공격", "회피", "징표 사용", "치명타 피해"],
    no: ["Skattejakt: Griffinskolens utstyr", "Finn alle tegningene til Griffinskolens utstyr. 5/6", "Gjennomsøk baronettens borg.", "Stålsverd", "Raskt angrep", "Kraftig angrep", "Unnvik", "Bruk tegn", "Kritisk skade"],
    pl: ["Poszukiwania: rynsztunek Szkoły Gryfa", "Znajdź wszystkie schematy rynsztunku Szkoły Gryfa. 5/6", "Przeszukaj warownię baroneta.", "Broń stalowa", "Szybki atak", "Silny atak", "Unik", "Rzuć Znak", "Obrażenia krytyczne"],
    pt: ["Caça ao tesouro: equipamento da Escola do Grifo", "Encontre todos os diagramas do equipamento da Escola do Grifo. 5/6", "Vasculhe a fortaleza do baronete.", "Espada de aço", "Ataque rápido", "Ataque forte", "Esquiva", "Lançar Sinal", "Dano crítico"],
    ro: ["Vânătoare de comori: echipamentul Școlii Grifonului", "Găsește toate schițele echipamentului Școlii Grifonului. 5/6", "Scotocește fortăreața baronetului.", "Sabia de oțel", "Atac rapid", "Atac puternic", "Eschivă", "Folosește Semnul", "Daune critice"],
    ru: ["Охота за сокровищами: снаряжение школы Грифона", "Найдите все чертежи снаряжения школы Грифона. 5/6", "Обыщите крепость баронета.", "Стальной меч", "Быстрая атака", "Сильная атака", "Уклонение", "Использовать Знак", "Критический урон"],
    es: ["Búsqueda del tesoro: equipo de la Escuela del Grifo", "Encuentra todos los diagramas del equipo de la Escuela del Grifo. 5/6", "Registra la fortaleza del baronet.", "Espada de acero", "Ataque rápido", "Ataque fuerte", "Esquivar", "Lanzar Señal", "Daño crítico"],
    sv: ["Skattjakt: Gripskolans utrustning", "Hitta alla ritningar till Gripskolans utrustning. 5/6", "Genomsök baronetens borg.", "Stålsvärd", "Snabb attack", "Kraftig attack", "Undvik", "Använd tecken", "Kritisk skada"],
    th: ["ล่าสมบัติ: ชุดอุปกรณ์สำนักกริฟฟิน", "ค้นหาพิมพ์เขียวชุดอุปกรณ์สำนักกริฟฟินทั้งหมด 5/6", "ค้นป้อมของบารอเน็ต", "ดาบเหล็กกล้า", "โจมตีเร็ว", "โจมตีหนัก", "หลบ", "ใช้สัญลักษณ์", "ความเสียหายคริติคอล"],
    tr: ["Hazine Avı: Grifon Okulu Teçhizatı", "Grifon Okulu teçhizatının tüm şemalarını bul. 5/6", "Baronetin kalesini ara.", "Çelik kılıç", "Hızlı saldırı", "Güçlü saldırı", "Kaçın", "İşaret kullan", "Kritik hasar"],
    uk: ["Полювання за скарбами: спорядження школи Грифона", "Знайдіть усі креслення спорядження школи Грифона. 5/6", "Обшукайте фортецю баронета.", "Сталевий меч", "Швидка атака", "Сильна атака", "Ухилення", "Використати Знак", "Критична шкода"],
    vi: ["Săn kho báu: Trang bị trường phái Sư Thứu", "Tìm tất cả bản thiết kế trang bị trường phái Sư Thứu. 5/6", "Lục soát pháo đài của tòng nam tước.", "Kiếm thép", "Tấn công nhanh", "Tấn công mạnh", "Né tránh", "Thi triển Ấn", "Sát thương chí mạng"],
};

// The name tag and the line in the speech bubble, longer than the Korean so that it does not fit unless the label may grow.
const ANIMAL_CROSSING: Record<string, [string, string]> = {
    ar: ["توم نوك", "هذا ليس فيه ميزات كثيرة وهو بسيط إلى حد ما، لذا ربما يكون استخدامه أسهل عليك قليلًا من الآخر في الواقع."],
    bs: ["Tom Nook", "Ovaj nema toliko mogućnosti i prilično je jednostavan, pa će ti možda biti čak i malo lakši za korištenje od onog drugog."],
    bg: ["Том Нук", "Този няма толкова много функции и е доста прост, така че може дори да ти е малко по-лесно да го използваш от другия."],
    "zh-CN": ["狸克", "这个的功能其实没有那么多，而且用起来也相当简单，所以说不定对你来说，它反而会比另一个更容易上手一点哦"],
    "zh-TW": ["狸克", "這個的功能其實沒有那麼多，而且用起來也相當簡單，所以說不定對你來說，它反而會比另一個更容易上手一點喔"],
    hr: ["Tom Nook", "Ovaj nema toliko mogućnosti i prilično je jednostavan, pa ćeš ga možda čak i malo lakše koristiti nego onaj drugi."],
    cs: ["Tom Nook", "Tenhle nemá tolik funkcí a je docela jednoduchý, takže se ti s ním možná bude pracovat dokonce o trochu snáz než s tím druhým."],
    da: ["Tom Nook", "Den her har ikke så mange funktioner og er ret enkel, så den er måske endda en smule lettere for dig at bruge end den anden."],
    nl: ["Tom Nook", "Deze heeft niet zoveel functies en is best eenvoudig, dus misschien is hij voor jou zelfs een beetje makkelijker in gebruik."],
    en: ["Tom Nook", "This one doesn't have as many features and it's pretty simple, so it might actually be a little easier for you to use."],
    fi: ["Tom Nook", "Tässä ei ole yhtä paljon toimintoja, ja se on aika yksinkertainen, joten sitä voi olla sinulle jopa vähän helpompi käyttää."],
    fr: ["Tom Nook", "Celui-ci n'a pas autant de fonctions et il est assez simple, alors il sera peut-être même un peu plus facile à utiliser pour toi."],
    de: ["Tom Nook", "Das hier hat nicht so viele Funktionen und ist ziemlich einfach, also ist es für dich vielleicht sogar etwas leichter zu bedienen."],
    el: ["Τομ Νουκ", "Αυτό δεν έχει τόσες πολλές λειτουργίες και είναι αρκετά απλό, οπότε ίσως σου είναι ακόμα και λίγο πιο εύκολο στη χρήση."],
    he: ["טום נוק", "אין בו הרבה אפשרויות והוא די פשוט, אז אולי אפילו יהיה לך קצת יותר קל להשתמש בו מאשר בשני."],
    hi: ["टॉम नुक", "इसमें उतनी ज़्यादा सुविधाएँ नहीं हैं और यह काफ़ी सरल भी है, इसलिए शायद इसे इस्तेमाल करना तुम्हारे लिए दूसरे वाले से थोड़ा और आसान हो।"],
    hu: ["Tom Nook", "Ennek nincs olyan sok funkciója, és elég egyszerű, így talán még egy kicsit könnyebb is lesz neked használni, mint a másikat."],
    id: ["Tom Nook", "Yang ini tidak punya terlalu banyak fitur dan cukup sederhana, jadi mungkin malah sedikit lebih mudah untuk kamu pakai."],
    it: ["Tom Nook", "Questo non ha così tante funzioni ed è piuttosto semplice, quindi forse per te sarà perfino un po' più facile da usare."],
    ja: ["たぬきち", "これはそこまで機能が多くないし、わりとシンプルだから、もしかするとキミにはあっちより少し使いやすいかもしれないね"],
    ko: ["너굴", "이건 기능이 그렇게 많지 않고 꽤 단순해서, 어쩌면 오히려 저쪽보다 당신이 사용하기에 조금 더 쉬울지도 몰라요"],
    no: ["Tom Nook", "Denne har ikke så mange funksjoner og er ganske enkel, så den er kanskje til og med litt lettere for deg å bruke enn den andre."],
    pl: ["Tom Nook", "Ten nie ma aż tylu funkcji i jest dość prosty, więc może nawet będzie ci się go trochę łatwiej używać niż tamtego."],
    pt: ["Tom Nook", "Este não tem tantas funções e é bem simples, então talvez seja até um pouco mais fácil para você usar do que o outro."],
    ro: ["Tom Nook", "Acesta nu are atât de multe funcții și e destul de simplu, așa că poate îți va fi chiar puțin mai ușor să-l folosești."],
    ru: ["Том Нук", "У этого не так много функций, и он довольно простой, так что, может быть, тебе даже будет немного проще им пользоваться."],
    es: ["Tom Nook", "Este no tiene tantas funciones y es bastante sencillo, así que quizá incluso te resulte un poco más fácil de usar que el otro."],
    sv: ["Tom Nook", "Den här har inte lika många funktioner och är ganska enkel, så den kanske till och med är lite lättare för dig att använda."],
    th: ["ทอม นุ๊ก", "อันนี้ไม่ได้มีฟังก์ชันเยอะขนาดนั้นและก็ค่อนข้างเรียบง่าย ก็เลยอาจจะใช้งานง่ายกว่าอีกอันสำหรับคุณนิดหน่อยด้วยซ้ำนะ"],
    tr: ["Tom Nook", "Bunun o kadar çok özelliği yok ve oldukça basit, bu yüzden kullanması senin için belki diğerinden biraz daha kolay bile olur."],
    uk: ["Том Нук", "У цього не так багато функцій, і він досить простий, тож, можливо, тобі навіть буде трохи легше ним користуватися."],
    vi: ["Tom Nook", "Cái này không có nhiều chức năng lắm và khá đơn giản, nên có lẽ bạn sẽ thấy nó còn dễ dùng hơn cái kia một chút đấy."],
};

// What the same button says in full and in a shorter translation, where the full one is too long for it.
const TAKE_ALL: Record<string, [string, string]> = {
    ar: ["خذ كل الأغراض من هنا", "خذ الكل"],
    bs: ["Uzmi sve stvari odavde", "Uzmi sve"],
    bg: ["Вземи всичко оттук", "Вземи всичко"],
    "zh-CN": ["拿走里面的所有物品", "全部拿走"],
    "zh-TW": ["拿走裡面的所有物品", "全部拿走"],
    hr: ["Uzmi sve stvari odavde", "Uzmi sve"],
    cs: ["Vzít všechny předměty", "Vzít vše"],
    da: ["Tag det hele med herfra", "Tag alt"],
    nl: ["Alle spullen meenemen", "Pak alles"],
    en: ["Take everything inside", "Take it all"],
    fi: ["Ota ihan kaikki mukaan", "Ota kaikki"],
    fr: ["Prendre tous les objets", "Tout prendre"],
    de: ["Alle Sachen mitnehmen", "Nimm alles"],
    el: ["Πάρε τα πάντα μαζί", "Πάρ' τα όλα"],
    he: ["קח את כל החפצים מכאן", "קח הכול"],
    hi: ["यहाँ की सारी चीज़ें ले लो", "सब ले लो"],
    hu: ["Minden tárgy elvétele", "Mindet el"],
    id: ["Ambil semua barang ini", "Ambil semua"],
    it: ["Prendi tutti gli oggetti", "Prendi tutto"],
    ja: ["中身をすべて手に入れる", "すべて取る"],
    ko: ["안의 물건 모두 가져가기", "모두 갖기"],
    no: ["Ta med deg alt sammen", "Ta alt"],
    pl: ["Zabierz stąd wszystko", "Weź wszystko"],
    pt: ["Pegar todos os objetos", "Pegar tudo"],
    ro: ["Ia toate obiectele aici", "Ia tot"],
    ru: ["Забрать всё с собой", "Взять всё"],
    es: ["Coger todos los objetos", "Coger todo"],
    sv: ["Ta med allt härifrån", "Ta allt"],
    th: ["เก็บของทั้งหมดไปด้วยเลย", "เก็บหมด"],
    tr: ["Bütün eşyaları topla", "Hepsini al"],
    uk: ["Забрати все з собою", "Взяти все"],
    vi: ["Lấy hết mọi thứ ở đây", "Lấy hết"],
};

type Rect = TextRegion['rect'];
// Left, top, right and foot of the letters in one row and how much they cover, as the text recognition measures them.
type Row = [number, number, number, number, number];
type Line = { text: string; rect: Rect; rows: Row[]; said: string; lineCount?: number };
const rect = (left: number, top: number, right: number, bottom: number): Rect => ({ left, top, right, bottom });

// A translation split the way the source sat on two rows of the screen: the last word apart, or two halves.
const lastApart = (s: string): [string, string] => {
    const words = s.split(' ');
    return words.length > 1 ? [words.slice(0, -1).join(' '), words[words.length - 1]] : [s.slice(0, -2), s.slice(-2)];
};
const halves = (s: string): [string, string] => {
    const words = s.split(' ');
    if (words.length < 2) return [s.slice(0, Math.ceil(s.length / 2)), s.slice(Math.ceil(s.length / 2))];
    const at = Math.ceil(words.length / 2);
    return [words.slice(0, at).join(' '), words.slice(at).join(' ')];
};

function linesOf(frame: PreviewFrame, lang: string): Line[] {
    if (frame === 'corner') return [];
    if (frame === 'witcher') {
        const [quest, place, task, line] = WITCHER[lang] ?? WITCHER.en;
        return [
            { text: 'QUEST AKTUALISIERT!', rect: rect(43, 391, 199, 407), rows: [[43, 392, 200, 406, 2.96]], said: quest },
            { text: 'KAER MORHEN', rect: rect(42, 421, 227, 448), rows: [[44, 422, 227, 447, 2.2]], said: place },
            { text: 'KAER MORHEN', rect: rect(1134, 237, 1200, 247), rows: [[1134, 237, 1201.2, 246, 2.56]], said: place },
            { text: 'Lauf mit Ciri die Mauern zum unteren\nBurghof entlang.', rect: rect(1088, 261, 1246, 290), rows: [[1088.9, 262, 1246, 272, 5.05], [1132, 277.9, 1202.2, 287, 2.64]], said: task, lineCount: 2 },
            { text: 'Ciri: Ich bin zuerst unten!', rect: rect(547, 590, 698, 605), rows: [[549, 590.6, 698, 602.6, 0]], said: line },
        ];
    }
    if (frame === 'witcherPl') {
        const [title, goal, next, steel, fast, strong, dodge, sign, crit] = WITCHER_PL[lang] ?? WITCHER_PL.en;
        const [title1, title2] = lastApart(title.toLocaleUpperCase(lang));
        const [goal1, goal2] = halves(goal);
        return [
            { text: 'POSZUKIWANIA: RYNSZTUNEK SZKOŁY', rect: rect(1034, 283, 1254, 293), rows: [[1034.9, 283, 1253, 294, 6.18]], said: title1 },
            { text: 'GRYFA', rect: rect(1124, 299, 1166, 309), rows: [[1125.7, 299, 1162.2, 310, 1.02]], said: title2 },
            { text: 'Znajdź wszystkie schematy rynsztunku', rect: rect(1039, 333, 1245, 346), rows: [[1040, 332, 1246, 344, 4.91]], said: goal1 },
            { text: 'wiedźmińskiej szkoły cechu gryfa. 5/6', rect: rect(1045, 352, 1245, 366), rows: [[1042, 352, 1244, 364, 4.83]], said: goal2 },
            { text: 'Przeszukaj warownię baroneta.', rect: rect(1059, 378, 1226, 392), rows: [[1059, 376.6, 1222, 388.6, 0]], said: next },
            { text: 'Broń stalowa', rect: rect(1096, 601, 1165, 613), rows: [[1097, 601.9, 1166, 612.3, 1.88]], said: steel },
            { text: 'Szybki atak', rect: rect(1085, 624, 1141, 637), rows: [[1087, 625.7, 1141.2, 635, 1.72]], said: fast },
            { text: 'Silny atak', rect: rect(1093, 653, 1141, 665), rows: [[1095, 653, 1142, 663, 1.49]], said: strong },
            { text: 'Lewy Shift', rect: rect(1177, 654, 1227, 666), rows: [[1178, 654, 1225, 663.3, 1.49]], said: lang === 'pl' ? 'Lewy Shift' : 'Left Shift' },
            { text: 'Unik Alt', rect: rect(1120, 681, 1161, 692), rows: [[1121, 680.9, 1161, 690, 0]], said: `${dodge} Alt` },
            { text: 'Rzuć Znak Q', rect: rect(1093, 707, 1156, 719), rows: [[1093, 708, 1157, 718, 1.83]], said: `${sign} Q` },
            { text: 'Obrażenia krytyczne 1408', rect: rect(478, 307, 622, 321), rows: [[478.8, 304, 622, 318, 3.17]], said: `${crit} 1408` },
        ];
    }
    if (frame === 'takeAll') {
        const [full, shorter] = TAKE_ALL[lang] ?? TAKE_ALL.en;
        return [
            { text: 'Взять все', rect: rect(618, 357, 660, 365), rows: [[619, 357, 664, 364, 2.03]], said: full },
            { text: 'Взять все', rect: rect(618, 432, 660, 440), rows: [[619.8, 432, 664, 439, 2.05]], said: shorter },
        ];
    }
    const [name, line] = ANIMAL_CROSSING[lang] ?? ANIMAL_CROSSING.en;
    return [
        { text: '너굴', rect: rect(273, 471, 320, 495), rows: [[275, 472.8, 318.3, 496, 0.59]], said: name },
        { text: '이게 기능이 적고 단순해서\n어쩌면 사용하기 더', rect: rect(278, 519, 680, 615), rows: [[283, 521, 681, 556, 3.63], [283, 578, 568, 614, 2.61]], said: line, lineCount: 2 },
    ];
}

// The frame's text as OCR hands it over, one region a line, each with its translation.
export const frameText = (frame: PreviewFrame, lang: string): TextRegion[] =>
    linesOf(frame, lang).map(({ said, rows, ...line }) => ({
        ...line, isDialog: false, translatedText: said,
        letters: rows.map(([left, top, right, foot, ink], i) => ({
            text: line.text.split('\n')[i], left: left - line.rect.left, top: top - line.rect.top, right: right - line.rect.left, foot: foot - line.rect.top, ink,
        })),
    }));
