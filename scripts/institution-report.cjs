// Local bundled-source report; no database or credentials required.
const fs = require('fs'), zlib = require('zlib'), path = require('path');
const data = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(__dirname, '../prisma/data/institutions.json.gz'))));
console.log('id\tname\tsource\tdepartments\tinferredDepartments');
for (const i of data.institutions) {
  const departments = i.faculties.flatMap(f => f.departments);
  const clean = s => String(s).replace(/[\t\r\n]/g, ' ');
  console.log([i.id, clean(i.displayName || i.name), i.id === 'uofa' ? 'curated' : 'raw IBASS (check overrides)', departments.length, departments.filter(d => d.derived).length].join('\t'));
}
