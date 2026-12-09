"""生成有限字段的公开备用快照；不读取或发布任何凭据。"""
import json
import math
import urllib.request
from datetime import datetime, timedelta, timezone
from pathlib import Path

FIELDS = ('station', 'material', 'quantity', 'unit', 'sampleName', 'sampleNo', 'model',
          'manufacturer', 'factoryNo', 'arrivalDate', 'referenceDate', 'dateBasis', 'testDate', 'usage')


def snapshot(raw):
    if raw.get('success') is not True:
        raise ValueError('Invalid snapshot')
    datetime.fromisoformat(raw['readAt'].replace('Z', '+00:00'))
    today = datetime.now(timezone(timedelta(hours=8))).date().isoformat()
    result = {'success': True, 'readAt': raw['readAt']}
    for key, limit in (('latestBatches', 12), ('latestAsphaltBatches', 11)):
        rows = raw.get('latestAsphaltBatchesV2', raw.get(key)) if key == 'latestAsphaltBatches' else raw.get(key)
        if not isinstance(rows, list) or len(rows) > limit:
            raise ValueError('Missing latest batches')
        result[key] = []
        seen = set()
        for row in rows:
            material = row.get('material')
            quantity = row.get('quantity')
            asphalt = key == 'latestAsphaltBatches'
            if type(material) is not int or not 0 <= material < (11 if asphalt else 6) or type(quantity) not in (int, float) or not math.isfinite(quantity) or quantity <= 0 or row.get('unit') != 't' or not asphalt and row.get('station') not in (0, 1):
                raise ValueError('Invalid batch')
            identity = material if asphalt else (row['station'], material)
            if identity in seen:
                raise ValueError('Duplicate batch')
            seen.add(identity)
            date = row['referenceDate'] if asphalt else row['arrivalDate']
            if datetime.strptime(date, '%Y-%m-%d').date().isoformat() != date:
                raise ValueError('Invalid date')
            if date > today:
                continue
            test_date = row.get('testDate')
            if test_date not in (None, '') and datetime.strptime(test_date, '%Y-%m-%d').date().isoformat() != test_date:
                raise ValueError('Invalid test date')
            result[key].append({name: row[name] for name in FIELDS if name in row})
    return result


if __name__ == '__main__':
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    request = urllib.request.Request('https://s1.z100.vip:23100/api/materials', headers={'Accept': 'application/json'})
    with opener.open(request, timeout=50) as response:
        result = snapshot(json.load(response))
    destination = Path(__file__).resolve().parents[1] / 'data.json'
    destination.write_text(json.dumps(result, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    print('Validated latest batches at ' + result['readAt'])
