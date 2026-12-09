/**
 * A few hundred of the worst passwords that are at least 10 characters long (shorter ones are
 * already rejected by the length rule). Lowercase: the policy lowercases before comparing.
 * This is a deliberately small local list, not a breach corpus: it blocks the obvious choices
 * without adding a dependency or a network call.
 */
const ENTRIES = `
1234567890 0123456789 1234567891 12345678910 123456789012 1234567890123 0987654321 9876543210
1111111111 0000000000 2222222222 1212121212 1122334455 1231231234 123123123123 123456123456
12345678901 111111111111 1q2w3e4r5t 1qaz2wsx3edc 1qazxsw23edc 1q2w3e4r5t6y 1qaz@wsx3edc q1w2e3r4t5
qwertyuiop qwertyuiop1 qwertyuiop123 qwerty1234 qwerty12345 qwerty123456 qwertyuiopasdfghjkl
asdfghjkl1 asdfghjkl asdfghjkl123 asdfghjklqwerty zxcvbnm123 zxcvbnmasdf asdfasdfasdf
qazwsxedc123 qazwsxedcrfv zaq12wsxcde3 qweasdzxc123 qwertyasdfgh qweqweqweqwe abcdefghij abcdefghijk
abcdefghijkl abcd123456 abcd1234567 abc1234567 abc123456789 password1 password12 password123
password1234 password12345 password123456 password1234567 password123! password1! password01
password2024 password2025 password2026 password!23 passw0rd123 passw0rd1234 p@ssw0rd123
p@ssword123 p@ssw0rd1234 p@55w0rd123 pass123456 pass1234567 passpass123 passwordpassword
mypassword1 mypassword123 mypassword12 mypass12345 mypassword! letmein123 letmein1234 letmeinplease
welcome123 welcome1234 welcome12345 welcome2024 welcome2025 welcome2026 welcome!123 bienvenido1
bienvenido123 bienvenida123 contrasena1 contrasena12 contrasena123 contrasena1234 contraseña123
contraseña1 micontrasena micontraseña mipassword1 mipassword123 clave123456 clave1234567 clave12345
miclave1234 miclave12345 usuario123 usuario1234 usuario12345 admin12345 admin123456 admin1234567
administrator administrator1 administrator123 admin@12345 admin@123456 adminadmin adminadmin1
adminadmin123 admin1admin1 root123456 rootroot123 toor123456 changeme123 changeme1234 changeme12345
changeit123 change_me123 changemenow default1234 default12345 test123456 test1234567 testtest123
testing1234 testing12345 guest12345 guest123456 sunshine123 sunshine1234 princess123 princess1234
football123 football1234 baseball123 basketball1 superman123 batman12345 iloveyou123 iloveyou1234
iloveyou12 iloveyou!! iloveyou2 monkey12345 monkey123456 dragon12345 dragon123456 master12345
master123456 shadow12345 shadow123456 michael1234 jennifer123 jessica1234 charlie1234 mustang123
mustang1234 trustno1234 trustno1trustno1 starwars123 pokemon123 whatever123 whatever1234 freedom123
freedom1234 ashley12345 qazwsx123456 internet123 computer123 computer1234 server12345 server123456
database123 database1234 obrador123 obrador1234 obrador12345 obrador2026 obrador!123 obrador2025
obradoradmin contratista1 contratista123 contratista2026 empresa1234 empresa12345 empresa123456
empresa2026 constructora1 constructora123 supervisor1 supervisor123 supervisor1234 supervisor12345
seguridad123 seguridad1234 seguridad12345 higiene12345 obra123456 obra1234567 obras1234567
argentina123 argentina1234 argentina2026 argentina12345 buenosaires1 buenosaires123 cordoba12345
rosario12345 mendoza12345 boca123456 bocajuniors bocajuniors1 riverplate1 riverplate123 riverplate12
messi123456 maradona1010 maradona123 maradona10 futbol12345 futbol123456 123456qwerty 123456abcdef
123456789a 123456789q 123456789abc 123456789aa 1234567899 12345678900 1234554321 12345654321
123454321 1357924680 2468013579 147258369 1472583690 159753456 159357456852 741852963 7418529630
963852741 987654321 9876543210 987654321a 1029384756 0192837465 5555555555 6666666666 7777777777
8888888888 9999999999 3333333333 4444444444 aaaaaaaaaa aaaaaaaaaaaa abababababab aabbccddee
aabbccddeeff abcabcabcabc xxxxxxxxxx zzzzzzzzzz qqqqqqqqqq pppppppppp 1qaz1qaz1qaz 2wsx2wsx2wsx
qwer1234qwer asdf1234asdf zxcv1234zxcv qwerasdfzxcv 1234qwer1234 1234abcd1234 abcd1234abcd
q1w2e3r4t5y6 q1w2e3r4t5y6u7 a1b2c3d4e5 a1b2c3d4e5f6 abc123abc123 a1s2d3f4g5 z1x2c3v4b5 1a2b3c4d5e
`;

export const COMMON_PASSWORDS: ReadonlySet<string> = new Set(
  ENTRIES.split(/\s+/)
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0),
);
