// Fixture-level test: missing isBatting cannot establish a fielding placeholder.
// Exercise the actual internal formatter without exporting a test-only API.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const models = require('../../src/pkjs/models');
const source = fs.readFileSync(path.join(__dirname, '../../src/pkjs/api.js'), 'utf8');
const start = source.indexOf('function formatBreakdownLineScore(');
const end = source.indexOf('\nfunction getGameBreakdown(', start);
assert(start >= 0 && end > start);
const format = vm.runInNewContext(source.slice(start,end) + '\nformatBreakdownLineScore;', {models});
const cricket = models.sports.CRICKET;
const zero = {runs:0,wickets:0,overs:0};
// Five actual fielding entries captured in the December 2 live and final logs.
const captured = [
    {period:2,runs:0,wickets:0,overs:92,isBatting:false,displayValue:2,value:2},
    {period:1,runs:0,wickets:0,overs:32.3,isBatting:false,displayValue:1,value:1},
    {period:3,runs:0,wickets:0,overs:28,isBatting:false,displayValue:3,value:3},
    {period:1,runs:0,wickets:0,overs:20,isBatting:false,displayValue:1,value:1},
    {period:2,runs:0,wickets:0,overs:20,isBatting:false,displayValue:2,value:2}
];
for (const line of captured) assert.strictEqual(format(cricket,line), '');
assert.strictEqual(format(cricket,{...zero,isBatting:false}), '');
for (const overs of [0,1,20,92]) {
    assert.strictEqual(format(cricket,{...zero,overs,isBatting:true}), '0/0');
    assert.strictEqual(format(cricket,{...zero,overs}), '0/0');
    assert.strictEqual(format(cricket,{...zero,overs,isBatting:null}), '0/0');
}
for (let wickets=1; wickets<=10; wickets++) {
    assert.strictEqual(format(cricket,{runs:0,wickets,overs:1,isBatting:false}), '0/'+wickets);
}
assert.strictEqual(format(cricket,{runs:144,wickets:4,overs:18.2}), '144/4');
assert.strictEqual(format(cricket,{runs:328,wickets:10,isBatting:false}), '328/10');
assert.strictEqual(format(cricket,{displayValue:'0/0'}), '0/0');
assert.strictEqual(format(cricket,null), '');
const innings = lines => lines.map(line => format(cricket,line)).filter(x=>x !== '').join('  ');
assert.strictEqual(innings([{runs:203,wickets:6},captured[4]]),'203/6');
assert.strictEqual(innings([captured[3],{runs:153,wickets:9}]),'153/9');
assert.strictEqual(innings([{runs:328,wickets:10},captured[0],captured[2]]),'328/10');
assert.strictEqual(innings([{runs:123,wickets:10},captured[1],{runs:71,wickets:5}]),'123/10  71/5');
assert.strictEqual(format(models.sports.NFL,{value:0}), '0');
console.log('Cricket captured fielding entries, legitimate zero scores, and innings rendering: PASS');
