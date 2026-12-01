(() => {
  const read = key => JSON.parse(CitesStorage.getItem(key) || '[]');
  const normalize = value => String(value || '').replace(/\s/g, '').toLowerCase();
  const matches = (entry, animal) => entry.scientificName && animal.scientificName
    ? normalize(entry.scientificName) === normalize(animal.scientificName)
    : normalize(entry.species) === normalize(animal.species);
  const isEvent = doc => ['transfer', 'death'].includes(doc.kind);
  const entriesOf = doc => doc.speciesEntries?.length ? doc.speciesEntries : [{species:doc.species, scientificName:doc.scientificName, count:doc.initialCount}];
  function eventSpecies(animals) {
    const groups = new Map();
    animals.forEach(animal => {
      const key = normalize(animal.species) + ':' + normalize(animal.scientificName);
      if (!groups.has(key)) groups.set(key, {species:animal.species, scientificName:animal.scientificName || '', count:0});
      groups.get(key).count++;
    });
    return [...groups.values()];
  }
  // 원본 서류에서 해당 종이 아직 차감되지 않고 남은 수량
  function remainingFor(source, entry) {
    const sourceEntry = entriesOf(source).find(item => item.species && normalize(item.species) === normalize(entry.species));
    if (!sourceEntry) return 0;
    const changes = source.quantityChanges || [];
    const usedForSpecies = changes.filter(change => normalize(change.species) === normalize(sourceEntry.species)).reduce((sum, change) => sum + Number(change.count || 0), 0);
    const usedTotal = changes.reduce((sum, change) => sum + Number(change.count || 0), 0);
    const perSpecies = Number(sourceEntry.count) - usedForSpecies;
    const total = Number(source.initialCount ?? entriesOf(source).reduce((sum, item) => sum + Number(item.count || 0), 0)) - usedTotal;
    return Math.max(0, Math.min(perSpecies, total));
  }
  function normalizeEntries(list) {
    const entries = (list || []).map(entry => ({ species:String(entry.species || '').trim(), scientificName:String(entry.scientificName || '').trim(), count:Number(entry.count) }));
    if (!entries.length || entries.some(entry => !entry.species || !Number.isInteger(entry.count) || entry.count < 1)) throw new Error('종명과 수량을 확인해 주세요.');
    if (new Set(entries.map(entry => normalize(entry.species))).size !== entries.length) throw new Error('같은 종명은 한 줄로 합쳐 주세요.');
    return entries;
  }
  // 수량 방식 이벤트: 종별 수량을 원본 서류에서 차감한다(생성·수정 공용).
  function applyEventQuantities(doc, entries, documents) {
    const sources = documents.filter(source => !isEvent(source));
    if (doc.sourceDocumentId && !sources.some(source => source.id === doc.sourceDocumentId)) throw new Error('차감할 원본 서류를 찾지 못했습니다. 새로고침한 뒤 다시 선택해 주세요.');
    // 자동일 때는 먼저 등록한 서류부터 차감한다.
    const targets = doc.sourceDocumentId ? sources.filter(source => source.id === doc.sourceDocumentId) : [...sources].sort((a, b) => String(a.createdAt || '').localeCompare(String(b.createdAt || '')));
    const reason = doc.kind === 'transfer' ? '양도' : '폐사';
    for (const entry of entries) {
      const matched = targets.filter(source => entriesOf(source).some(item => item.species && normalize(item.species) === normalize(entry.species)));
      const available = matched.reduce((sum, source) => sum + remainingFor(source, entry), 0);
      if (available < entry.count) throw new Error(`${entry.species}: 차감할 수량이 부족합니다(남은 ${available}마리). 원본 서류의 남은 수량을 확인하거나 새 서류로 등록해 주세요.`);
      let needed = entry.count;
      for (const source of matched) {
        if (needed < 1) break;
        const remaining = remainingFor(source, entry);
        if (remaining < 1) continue;
        const count = Math.min(remaining, needed);
        source.quantityChanges = [...(source.quantityChanges || []), { id:doc.id + ':' + entry.species + ':' + source.id, eventDocumentId:doc.id, species:entry.species, count, reason, createdAt:new Date().toISOString() }];
        needed -= count;
      }
    }
  }
  // 수량이 모두 소진된 양수 서류의 연결 개체를 정리한다(증식 기록이 있는 개체는 남겨 둔다).
  function clearExhaustedAnimals(documents, animals, eventId) {
    const touched = documents.filter(item => !isEvent(item) && (item.quantityChanges || []).some(change => change.eventDocumentId === eventId));
    const removable = [];
    for (const source of touched) {
      const changes = source.quantityChanges || [];
      const total = Number(source.initialCount ?? entriesOf(source).reduce((sum, entry) => sum + Number(entry.count || 0), 0)) - changes.reduce((sum, change) => sum + Number(change.count || 0), 0);
      if (total > 0) continue;
      for (const id of source.animalIds || []) {
        const animal = animals.find(item => item.id === id);
        if (!animal || !['보유 중', '양도 예정'].includes(animal.status)) continue;
        const used = read('cites-breeding-records').some(record => [record.animalId, record.motherId, record.fatherId].includes(id));
        if (used) { animal.status = '양도 완료'; continue; }
        removable.push(animal);
      }
    }
    if (!removable.length) return [];
    const ids = new Set(removable.map(animal => animal.id));
    documents.forEach(doc => {
      doc.animalIds = (doc.animalIds || []).filter(id => !ids.has(id));
      doc.effects = (doc.effects || []).filter(effect => !ids.has(effect.animalId));
      (doc.quantityChanges || []).forEach(change => { if (ids.has(change.animalId)) delete change.animalId; });
    });
    return removable;
  }
  function write(changes) {
    const previous = Object.fromEntries(Object.keys(changes).map(key => [key, CitesStorage.getItem(key)]));
    const written = [];
    try {
      for (const [key, value] of Object.entries(changes)) { CitesStorage.setItem(key, JSON.stringify(value)); written.push(key); }
    } catch (error) {
      for (const key of written.reverse()) { if (previous[key] === null) CitesStorage.removeItem(key); else CitesStorage.setItem(key, previous[key]); }
      throw new Error('저장하지 못했습니다. 저장 공간을 확인해 주세요.', { cause:error });
    }
  }
  function saveDocument(input, editing = false) {
    const documents = read('cites-documents');
    const previous = documents.find(doc => doc.id === input.id);
    if (editing && !previous) throw new Error('수정할 서류가 삭제되었습니다. 새로고침해 주세요.');
    const doc = { ...previous, ...input, quantityChanges:previous?.quantityChanges || [], createdAt:previous?.createdAt || new Date().toISOString(), updatedAt:new Date().toISOString() };
    doc.kind = doc.kind || 'acquisition';
    if (!['acquisition', 'transfer', 'death'].includes(doc.kind)) throw new Error('서류 종류를 확인해 주세요.');
    if (!doc.title.trim()) throw new Error('서류 이름을 입력해 주세요.');
    if (editing && (previous.kind || 'acquisition') !== doc.kind) throw new Error('저장된 서류의 종류는 변경할 수 없습니다. 새 서류로 등록해 주세요.');
    if (isEvent(doc)) {
      const animals = read('cites-animals');
      doc.animalIds = [...new Set(doc.animalIds || [])];
      if (editing) {
        if (JSON.stringify([...doc.animalIds].sort()) !== JSON.stringify([...(previous.animalIds || [])].sort())) throw new Error('처리된 동물은 변경할 수 없습니다. 서류를 삭제해 처리를 되돌린 뒤 다시 등록해 주세요.');
        const numberMode = !(previous.animalIds || []).length && !doc.animalIds.length;
        if (numberMode) {
          // 수량으로 등록한 서류는 종·수량을 고칠 수 있다. 기존 차감을 지우고 새 수량으로 다시 적용한다.
          documents.forEach(source => { source.quantityChanges = (source.quantityChanges || []).filter(change => change.eventDocumentId !== doc.id); });
          const entries = normalizeEntries(doc.speciesEntries);
          applyEventQuantities(doc, entries, documents);
          doc.effects = [];
          doc.speciesEntries = entries;
          doc.initialCount = entries.reduce((sum, entry) => sum + entry.count, 0);
          doc.species = entries.map(entry => entry.species).join(', ');
          const removedAnimals = clearExhaustedAnimals(documents, animals, doc.id);
          const gone = new Set(removedAnimals.map(animal => animal.id));
          write({ 'cites-documents':documents.map(item => item.id === doc.id ? doc : item), 'cites-animals':animals.filter(animal => !gone.has(animal.id)) });
          return removedAnimals.map(animal => animal.name);
        }
        doc.speciesEntries = previous.speciesEntries; doc.initialCount = previous.initialCount; doc.effects = previous.effects;
        write({ 'cites-documents':documents.map(item => item.id === doc.id ? doc : item) });
        return;
      }
      if (!doc.animalIds.length) {
        const entries = normalizeEntries(doc.speciesEntries);
        applyEventQuantities(doc, entries, documents);
        doc.effects = [];
        doc.speciesEntries = entries;
        doc.initialCount = entries.reduce((sum, entry) => sum + entry.count, 0);
        doc.species = entries.map(entry => entry.species).join(', ');
        const removedAnimals = clearExhaustedAnimals(documents, animals, doc.id);
        const gone = new Set(removedAnimals.map(animal => animal.id));
        write({ 'cites-documents':[doc, ...documents], 'cites-animals':animals.filter(animal => !gone.has(animal.id)) });
        return removedAnimals.map(animal => animal.name);
      }
      doc.effects = [];
      const targetStatus = doc.kind === 'transfer' ? '양도 완료' : '폐사';
      const selected = doc.animalIds.map(id => animals.find(animal => animal.id === id));
      for (const animal of selected) {
        if (!animal || !['보유 중', '양도 예정'].includes(animal.status)) throw new Error('현재 보유 중인 동물만 처리할 수 있습니다. 목록을 다시 확인해 주세요.');
        const sources = documents.filter(source => !isEvent(source) && (source.animalIds || []).includes(animal.id));
        if (!sources.length) throw new Error(`${animal.name}: 연결된 양수·수입 서류가 없습니다. 먼저 서류를 연결해 주세요.`);
        for (const source of sources) {
          const entry = entriesOf(source).find(entry => matches(entry, animal));
          if (!entry) throw new Error(`${animal.name}: 원래 서류의 종 정보가 맞지 않습니다.`);
          const changes = source.quantityChanges || [];
          const used = changes.filter(change => normalize(change.species) === normalize(entry.species)).reduce((sum, change) => sum + Number(change.count || 0), 0);
          const totalUsed = changes.reduce((sum, change) => sum + Number(change.count || 0), 0);
          if (Number(entry.count) - used < 1 || Number(source.initialCount ?? entriesOf(source).reduce((sum,e) => sum + Number(e.count || 0),0)) - totalUsed < 1) throw new Error(`${source.title}: 남은 수량이 없습니다. 기존 양도·폐사 수량 기록을 먼저 확인해 주세요.`);
          source.quantityChanges = [...changes, {id:doc.id + ':' + animal.id, eventDocumentId:doc.id, animalId:animal.id, species:entry.species, count:1, reason:doc.kind === 'transfer' ? '양도' : '폐사', createdAt:new Date().toISOString()}];
        }
        doc.effects.push({animalId:animal.id, previousStatus:animal.status, sourceDocumentIds:sources.map(source => source.id)});
        animal.status = targetStatus; animal.statusDocumentId = doc.id; animal.updatedAt = new Date().toISOString();
      }
      doc.speciesEntries = eventSpecies(selected); doc.initialCount = selected.length; doc.species = doc.speciesEntries.map(entry => entry.species).join(', ');
      write({ 'cites-documents':[doc, ...documents], 'cites-animals':animals });
      return;
    }
    const entries = doc.speciesEntries;
    if (!entries.length || entries.some(entry => !entry.species || !Number.isInteger(entry.count) || entry.count < 1)) throw new Error('종명과 수량을 확인해 주세요.');
    if (new Set(entries.map(entry => normalize(entry.species))).size !== entries.length) throw new Error('같은 종명은 한 줄로 합쳐 주세요.');
    const animals = read('cites-animals');
    doc.animalIds = [...new Set(doc.animalIds)];
    const linked = doc.animalIds.map(id => animals.find(animal => animal.id === id));
    if (linked.some(animal => !animal || !entries.some(entry => matches(entry, animal)))) throw new Error('연결 동물의 종명·학명이 서류와 맞지 않습니다. 연결 항목을 확인해 주세요.');
    for (const entry of entries) {
      const count = linked.filter(animal => matches(entry, animal)).length;
      const used = doc.quantityChanges.filter(change => normalize(change.species) === normalize(entry.species)).reduce((sum, change) => sum + Number(change.count || 0), 0);
      if (entry.count < Math.max(count, used)) throw new Error(`${entry.species}: 연결 동물 ${count}마리 또는 감소 기록 ${used}마리보다 수량을 줄일 수 없습니다.`);
      const added = linked.filter(animal => matches(entry, animal) && !(previous?.animalIds || []).includes(animal.id)).length;
      if (added > entry.count - used) throw new Error(`${entry.species}: 남은 수량을 초과하여 새 동물을 연결할 수 없습니다.`);
    }
    if (doc.quantityChanges.some(change => change.species && !entries.some(entry => normalize(entry.species) === normalize(change.species)))) throw new Error('양도·폐사 기록이 있는 종명은 삭제하거나 변경할 수 없습니다.');
    doc.initialCount = entries.reduce((sum, entry) => sum + entry.count, 0);
    if (doc.initialCount < Math.max(linked.length, doc.quantityChanges.reduce((sum, change) => sum + Number(change.count || 0), 0))) throw new Error('전체 관리 수량이 연결 동물 또는 감소 기록보다 작습니다.');
    const added = linked.filter(animal => !(previous?.animalIds || []).includes(animal.id)).length;
    if (added > doc.initialCount - doc.quantityChanges.reduce((sum, change) => sum + Number(change.count || 0), 0)) throw new Error('남은 전체 수량을 초과하여 연결할 수 없습니다.');
    doc.species = entries.map(entry => entry.species).join(', ');
    write({ 'cites-documents':editing ? documents.map(item => item.id === doc.id ? doc : item) : [doc, ...documents] });
  }
  function deleteDocument(id) {
    const documents = read('cites-documents');
    const doc = documents.find(doc => doc.id === id);
    if (!doc) return;
    if (!isEvent(doc) && documents.some(item => (item.effects || []).some(effect => effect.sourceDocumentIds?.includes(id)))) throw new Error('양도·폐사 서류에서 사용 중인 원본 서류입니다. 관련 처리 서류를 먼저 정리해 주세요.');
    const animals = read('cites-animals');
    if (isEvent(doc)) {
      for (const effect of doc.effects || []) {
        const animal = animals.find(animal => animal.id === effect.animalId);
        if (animal?.statusDocumentId === id) { animal.status = effect.previousStatus; delete animal.statusDocumentId; }
      }
      documents.forEach(source => { source.quantityChanges = (source.quantityChanges || []).filter(change => change.eventDocumentId !== id); });
    }
    write({ 'cites-documents':documents.filter(item => item.id !== id), ...(isEvent(doc) ? {'cites-animals':animals} : {}) });
  }
  function cancelManualChange(documentId, index, expected) {
    const documents = read('cites-documents');
    const doc = documents.find(item => item.id === documentId);
    const change = doc?.quantityChanges?.[index];
    if (!change || JSON.stringify(change) !== expected) throw new Error('감소 내역이 변경되었습니다. 새로고침 후 다시 확인해 주세요.');
    if (change.eventDocumentId) throw new Error('자동 처리 내역은 연결된 양도·폐사 서류에서 되돌려 주세요.');
    delete doc.cancelledQuantityChanges;
    doc.quantityChanges.splice(index, 1);
    write({'cites-documents':documents});
  }
  function assertAnimalDeletable(id) {
    const animal = read('cites-animals').find(item => item.id === id);
    const documents = read('cites-documents').filter(doc => (doc.animalIds || []).includes(id) || (doc.effects || []).some(effect => effect.animalId === id) || (doc.quantityChanges || []).some(change => change.animalId === id));
    const records = read('cites-breeding-records').filter(record => [record.animalId, record.motherId, record.fatherId].includes(id));
    if (documents.length || records.length || animal?.statusDocumentId) {
      throw new Error('이 개체는 삭제할 수 없습니다. 연결 서류 ' + documents.length + '건, 증식 기록 ' + records.length + '건이 있습니다. 먼저 서류 연결을 해제하고 증식 기록의 부모 연결을 수정하거나 기록을 삭제해 주세요. 양도·폐사 처리된 개체는 해당 처리 서류부터 정리해 주세요.');
    }
  }
  function deleteAnimal(id) {
    assertAnimalDeletable(id);
    write({'cites-animals':read('cites-animals').filter(animal => animal.id !== id)});
  }
  // Cancelled manual entries are no longer retained.
  try {
    const documents = read('cites-documents');
    if (documents.some(doc => Object.hasOwn(doc, 'cancelledQuantityChanges'))) {
      documents.forEach(doc => { delete doc.cancelledQuantityChanges; });
      write({'cites-documents':documents});
    }
  } catch { console.warn('취소 내역 정리를 저장하지 못했습니다. 다음에 다시 시도합니다.'); }
  window.CitesRecords = { saveDocument, deleteDocument, cancelManualChange, assertAnimalDeletable, deleteAnimal, isEvent, eventSpecies };
})();
