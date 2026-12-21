(() => {
  const api = window.TravelogSupabase, geo = window.TravelogMapModule;
  const trigger = document.querySelector('#tg-open');
  const panel = document.createElement('dialog');
  panel.id = 'tg';
  panel.setAttribute('aria-label','여행그룹');
  document.body.append(panel);
  const $ = selector => panel.querySelector(selector);
  const esc = v => String(v ?? '').replace(/[&<>"']/g,c => '&#'+c.charCodeAt(0)+';');
  const btn = (label,action,value='',active=false) =>
    `<button type="button" data-action="${action}" data-value="${esc(value)}" class="${active?'chosen':''}">${esc(label)}</button>`;
  const date = value => new Date(value).toLocaleString('ko-KR',{month:'short',day:'numeric',hour:'2-digit',minute:'2-digit',hour12:false});
  const tabs = ['채팅','일정','지도','가이드','멤버'];
  let user, groups=[], group, members=[], events=[], owned=[], friends=[], page, tab, editing, map, marker;
  let busy=false, version=0, pendingGuide, position;
  const leader = () => group.leader===user;
  const accepted = () => members.filter(m=>m.state==='accepted');
  const plans = () => events.filter(e=>['meeting','schedule'].includes(e.kind)).sort((a,b)=>Date.parse(a.at_time)-Date.parse(b.at_time));
  const cards = () => getPurchasedGuideCards().filter(c=>owned.includes(c.supabaseGuideId || c.id));
  const cardFor = id => cards().find(c=>(c.supabaseGuideId || c.id)===id);
  const preference = () => 'travelog.meeting.'+user;
  const reminder = () => Number(localStorage.getItem(preference()) ?? 30);

  async function rpc(op,payload={}) {
    const {data,error}=await api.getClient().rpc('travel_group_v1',{op,payload});
    if(error) throw error;
    return data;
  }
  function fail(error) {
    const message = error.code==='PGRST202' ? '여행그룹 서버 설치가 필요합니다.' :
      error.message==='AUTH' ? '로그인 후 이용해 주세요.' :
      error.message==='DENIED' ? '참여 권한이 없습니다.' :
      '저장 또는 조회에 실패했습니다. 연결과 입력 내용을 확인해 주세요.';
    if($('#tg-error')) $('#tg-error').textContent=message;
    else window.TravelogApp?.showToast(message);
  }
  async function run(fn) {
    if(busy) return;
    busy=true;
    try { await fn(); } catch(e){ fail(e); } finally { busy=false; }
  }
  function frame(title,html) {
    map?.remove();
    map=marker=null;
    page=title;
    panel.innerHTML=`<header>${btn('‹ 이전','back')}<strong>${esc(title)}</strong>${btn('닫기','close')}</header>
      <div id="tg-error" role="alert"></div><section>${html}</section>`;
    panel.scrollTop=0;
  }
  function heading(g) {
    return `<h3>${esc(g.cover)} ${esc(g.name)}</h3><small>${esc(g.starts)} ~ ${esc(g.ends)} · ${g.count}명</small>`;
  }
  function upcoming(e) {
    if(!e) return '<p>예정된 모임이 없습니다.</p>';
    const min=Math.max(0,Math.ceil((Date.parse(e.at_time)-Date.now())/60000));
    return `<p>다음 모임 · ${esc(e.place)}<br>${date(e.at_time)} · ${Math.floor(min/60)}시간 ${min%60}분 남음</p>`;
  }
  function list() {
    group=null;
    frame('여행그룹',btn('＋ 그룹 만들기','create','',true)+
      groups.map(g=>`<article>${heading(g)}${g.state==='invited'?
        `<p>${esc(g.host)}님이 초대했습니다.</p>${btn('참여','accepted',g.id,true)}${btn('거절','declined',g.id)}`:
        upcoming(g.meetings?.[0])+btn('그룹 보기','open',g.id,true)+
        (g.leader===user?btn('그룹 삭제','delete',g.id):'')}</article>`).join('')+
      (!groups.length?'<p>친구와 첫 여행을 계획해 보세요.</p>':'')+
      `<label>모임 알림 <select id="tg-time">${[0,10,30,60,1440].map(n=>`<option value="${n}" ${n===reminder()?'selected':''}>${n===1440?'하루 전':n===60?'1시간 전':n?n+'분 전':'끔'}</option>`).join('')}</select></label>
      <small>여행그룹을 연 뒤 이 페이지가 실행되는 동안 알립니다.</small>`+
      (window.Notification && Notification.permission==='default'?btn('웹 알림 허용','notify'):''));
  }
  function choices() {
    return friends.filter(f=>!group || !members.some(m=>m.uid===f.id)).map(f=>
      `<label><input type="checkbox" name="friends" value="${esc(f.id)}"> ${esc(f.name)}</label>`).join('') || '<p>초대 가능한 친구가 없습니다.</p>';
  }
  function form(op,html,label) {
    return `<form data-op="${op}">${html}<button class="chosen">${label}</button></form>`;
  }
  const field=(label,name,type='text',value='',max=150,required=true)=>
    `<label>${label}<input name="${name}" type="${type}" maxlength="${max}" value="${esc(value)}" ${required?'required':''}></label>`;
  function create() {
    frame('그룹 만들기',form('create',field('그룹명','body','text','',60)+
      '<label>대표 이미지<select name="cover"><option>🏝️</option><option>⛰️</option><option>🚆</option><option>🏕️</option></select></label>'+
      field('시작일','starts','date')+field('종료일','ends','date')+field('설명','description','text','',500,false)+
      '<h3>친구 초대</h3>'+choices()+btn('취소','cancel-create'),'그룹 만들기'));
  }
  function canDiscardGroup() {
    const form=$('form[data-op="create"]');
    if(!form) return true;
    if(busy) return false;
    const changed=Array.from(form.elements).some(el=>{
      if(el.tagName==='SELECT') return el.selectedIndex!==0;
      if(el.tagName!=='INPUT') return false;
      return el.type==='checkbox'?el.checked:el.value!==el.defaultValue;
    });
    return !changed || confirm('그룹 만들기를 취소할까요?\n작성한 내용과 초대할 친구 선택이 사라집니다.');
  }
  function arrival(e) {
    return ['이동중','도착','늦어요'].map((s,i)=>btn(['출발했어요','도착했어요','늦어요'][i],'arrival',e.id+'|'+s,
      events.some(a=>a.meeting===e.id && a.sender===user && a.body===s))).join('')+
      '<p>'+accepted().map(m=>esc(m.name)+' · '+esc(events.find(a=>a.meeting===e.id && a.sender===m.uid)?.body || '미확인')).join('<br>')+'</p>';
  }
  function distance(e) {
    // TODO: add ETA only when a routing service is available.
    return position ? '직선 '+Math.round(geo.getDistanceInMeters(position.lat,position.lng,e.lat,e.lng))+' m' : '';
  }
  function chat() {
    return events.filter(e=>['system','chat'].includes(e.kind)).map(e=>
      `<article><small>${e.kind==='system'?'SYSTEM':esc(members.find(m=>m.uid===e.sender)?.name || '이전 멤버')} · ${date(e.created_at)}</small><p>${esc(e.body)}</p></article>`).join('');
  }
  function schedule() {
    const items=plans();
    const row=e=>`<article><strong>${date(e.at_time)} · ${esc(e.body)}</strong><p>${esc(e.place)} ${esc(e.address)}<br>${esc(e.memo)}</p>
      ${e.kind==='meeting'?btn('지도보기','pin',e.id)+arrival(e):''}${leader()?btn('수정','edit',e.id):''}</article>`;
    return (leader()?btn('＋ 모임','meeting')+btn('＋ 일정','schedule'):'')+
      items.filter(e=>Date.parse(e.at_time)>=Date.now()).map(row).join('')+
      '<h3>지난 일정</h3>'+items.filter(e=>Date.parse(e.at_time)<Date.now()).reverse().map(row).join('');
  }
  function guides() {
    const shared=events.filter(e=>e.kind==='guide');
    return btn('내 보관함','library')+shared.map(e=>`<article>${esc(e.body)}<br>${cardFor(e.guide)?
      btn('가이드 보기','view',e.guide)+btn('가이드 실행','start',e.guide):'내 보관함에 구매·저장한 후 이용할 수 있습니다.'}</article>`).join('')+
      '<h3>보관함에서 공유</h3>'+cards().map(c=>{
        const id=c.supabaseGuideId || c.id;
        return shared.some(e=>e.guide===id)?'':btn(c.name+' 공유','guide',id);
      }).join('');
  }
  function people() {
    return members.map(m=>`<article>${esc(m.name)} ${m.uid===group.leader?'그룹장':m.state==='invited'?'초대 중':''}
      ${leader() && m.uid!==user?btn('제외','remove',m.uid):''}</article>`).join('')+
      (leader()?form('invite',choices(),'친구 초대')+btn('그룹 삭제','delete'):btn('그룹 나가기','leave'));
  }
  function detail(focus) {
    const next=plans().find(e=>e.kind==='meeting' && Date.parse(e.at_time)>=Date.now());
    frame('그룹 상세',heading(group)+`<p>${esc(group.description)}</p><div class="tg-tabs">${tabs.map(t=>btn(t,'tab',t,t===tab)).join('')}</div>`+
      (tab==='채팅'?`<article>${upcoming(next)}${next?btn('지도보기','pin',next.id)+btn('내 거리','gps')+distance(next)+arrival(next):''}</article>
      <div id="tg-log" aria-live="polite">${chat()}</div>`+form('chat','<input name="body" required maxlength="1500" placeholder="메시지 입력" aria-label="메시지">','전송'):
      tab==='일정'?schedule():tab==='멤버'?people():tab==='가이드'?guides():btn('현재 위치','gps')+'<div class="tg-map"></div>'));
    if(tab==='지도') showMap(false,focus);
    if($('#tg-log')) $('#tg-log').scrollTop=$('#tg-log').scrollHeight;
  }
  function editor(kind,e={}) {
    editing=e;
    const d=e.at_time?new Date(e.at_time):null;
    const local=d?new Date(+d-d.getTimezoneOffset()*60000).toISOString().slice(0,16):group.starts+'T09:00';
    frame(kind==='meeting'?'모임 설정':'일정 설정',form(kind,
      field('제목','body','text',e.body)+field('날짜와 시간 (기기 시간대)','at_time','datetime-local',local)+
      field('장소명','place','text',e.place)+field('주소','address','text',e.address,250,false)+
      field('메모','memo','text',e.memo,500,false)+(kind==='meeting'?
      btn('지도에서 장소 선택','pick')+'<output></output><div class="tg-map" hidden></div>':''),'저장'));
    if(e.lat!=null) selectPoint(e);
  }
  function selectPoint({lat,lng}) {
    editing={...editing,lat,lng};
    $('output').textContent=lat.toFixed(5)+', '+lng.toFixed(5);
    if(map) {
      marker?.remove();
      marker=pin([lat,lng],'👥','모임');
    }
  }
  function pin(point,icon,title) {
    const label=document.createElement('span');
    label.textContent=title;
    return L.marker(point,{icon:L.divIcon({html:icon,className:'tg-pin',iconSize:[32,32]})}).addTo(map).bindPopup(label);
  }
  function showMap(picking,focus) {
    if(map) return;
    $('.tg-map').hidden=false;
    map=geo.createGroupMap($('.tg-map'));
    if(picking) {
      map.on('click',e=>selectPoint(e.latlng));
      if(editing.lat!=null) {
        map.setView([editing.lat,editing.lng],16);
        selectPoint(editing);
      }
      $('.tg-map').scrollIntoView({block:'nearest'});
      return;
    }
    const points=[];
    for(const e of events) {
      if(e.kind==='meeting') {
        points.push([e.lat,e.lng]);
        pin(points.at(-1),'👥',e.place+' '+date(e.at_time)+' '+distance(e));
      }
      if(e.kind==='guide' && cardFor(e.guide)) {
        for(const stop of cardFor(e.guide).stops || []) {
          if(!Number.isFinite(stop.lat)||!Number.isFinite(stop.lng)) continue;
          points.push([stop.lat,stop.lng]);
          pin(points.at(-1),'📍',stop.name || e.body);
        }
      }
    }
    if(position) {
      points.push([position.lat,position.lng]);
      pin(points.at(-1),'🔵','내 위치');
    }
    if(focus) map.setView([focus.lat,focus.lng],16);
    else if(points.length) map.fitBounds(points,{padding:[25,25],maxZoom:16});
  }
  async function refresh(id) {
    const token=version;
    const rows=await rpc('list');
    const current=rows.find(g=>g.id===id && g.state==='accepted');
    const data=current && await rpc('detail',{gid:id});
    if(token!==version) return;
    groups=rows;
    trigger.textContent='여행그룹 보기 · '+rows.length;
    if(!current) return list();
    group=current;
    ({members,events,owned}=data);
    detail();
  }
  function close(launch) {
    pendingGuide=launch;
    page='closing';
    history.back();
  }
  function clearAccount() {
    version++;
    user=position=pendingGuide=null;
    groups=[]; friends=[]; events=[]; members=[]; owned=[];
    trigger.textContent='여행그룹 보기';
    if(panel.open) close();
  }
  api.onAuthStateChange?.((event,session)=>{
    if(user && (event==='SIGNED_OUT'||session?.user.id!==user)) clearAccount();
  });
  window.addEventListener('popstate',()=>{
    if(!panel.open) return;
    if(page==='그룹 만들기' && !canDiscardGroup()) {
      history.pushState({travelGroup:true},'');
      return;
    }
    if(page==='closing'||busy||page==='여행그룹') {
      version++;
      map?.remove();
      map=group=position=null;
      panel.close();
      panel.replaceChildren();
      pendingGuide?.();
      pendingGuide=null;
      return;
    }
    if(page==='모임 설정'||page==='일정 설정') detail();
    else if(group && tab!=='채팅') { tab='채팅'; detail(); }
    else list();
    history.pushState({travelGroup:true},'');
  });
  panel.oncancel=e=>{ e.preventDefault(); history.back(); };
  trigger.onclick=()=>run(async()=>{
    const session=(await api.getClient()?.auth.getSession())?.data.session;
    if(!session) throw Error('AUTH');
    user=session.user.id;
    frame('여행그룹','불러오는 중…');
    panel.showModal();
    history.pushState({travelGroup:true},'');
    const token=version;
    friends=await api.fetchFriends({requireSession:true,interactiveLogin:false});
    if(token===version) await refresh();
  });
  panel.onclick=e=>{
    const button=e.target.closest('[data-action]');
    if(!button) return;
    const {action,value}=button.dataset;
    if(action==='back') return history.back();
    if(action==='close') {
      if(canDiscardGroup()) close();
      return;
    }
    run(async()=>{
      const item=events.find(x=>x.id===value), token=version;
      switch(action) {
        case 'notify': return Notification.requestPermission();
        case 'create': return create();
        case 'cancel-create': return history.back();
        case 'open': tab='채팅'; return refresh(value);
        case 'tab': tab=value; return refresh(group.id);
        case 'pin': tab='지도'; return detail(item);
        case 'edit': return editor(item.kind,item);
        case 'schedule': case 'meeting': return editor(action);
        case 'pick': return showMap(true);
        case 'gps': return geo.requestCurrentLocation(p=>{
          if(token===version && page==='그룹 상세') { position=p; detail(); }
        },false);
        case 'library': return close(()=>document.querySelector('[data-localize="home_widget_title"]')?.scrollIntoView());
        case 'start': case 'view': {
          const data=await rpc('detail',{gid:group.id});
          if(token!==version) return;
          owned=data.owned;
          const c=cardFor(value);
          if(!c || !data.events.some(x=>x.guide===value)) return detail();
          return close(()=>action==='view'?window.openGuideIntroFromHome(c.id):window.startGuideFromHome(c.id));
        }
        case 'accepted': case 'declined':
          await rpc(action,{gid:value});
          if(token===version) await refresh();
          return;
        case 'delete': {
          const target=value?groups.find(g=>g.id===value):group;
          if(!target || target.leader!==user) return;
          if(!confirm(`‘${target.name}’ 여행그룹을 삭제하시겠습니까?\n모든 멤버에게 그룹의 일정, 모임, 채팅 정보가 더 이상 표시되지 않습니다.`)) return;
          await rpc('delete',{gid:target.id});
          if(token!==version) return;
          groups=groups.filter(g=>g.id!==target.id);
          trigger.textContent='여행그룹 보기 · '+groups.length;
          list();
          return;
        }
        case 'remove': case 'leave':
          if(!confirm(action==='leave'?'그룹에서 나가시겠습니까?':'그룹에서 제외하시겠습니까?')) return;
          break;
      }
      const [id,body]=value.split('|');
      await rpc(action,{gid:group.id,id:id||null,body});
      if(token===version) await refresh(group.id);
    });
  };
  panel.onsubmit=e=>{
    e.preventDefault();
    run(async()=>{
      const op=e.target.dataset.op, data=new FormData(e.target);
      const payload={...Object.fromEntries(data),gid:group?.id,friends:data.getAll('friends')};
      if(payload.starts>payload.ends) return $('#tg-error').textContent='여행 종료일을 확인해 주세요.';
      if(payload.at_time) {
        payload.at_time=new Date(payload.at_time).toISOString();
        payload.id=editing.id;
        if(op==='meeting') {
          if(editing.lat==null) return $('#tg-error').textContent='지도에서 모임 장소를 눌러 주세요.';
          Object.assign(payload,{lat:editing.lat,lng:editing.lng});
        }
      }
      const id=await rpc(op,payload);
      if(!panel.open) return;
      if(op==='create') tab='채팅';
      await refresh(id);
      if(op==='chat') $('input[name=body]')?.focus();
    });
  };
  panel.onchange=e=>{
    if(e.target.id==='tg-time') localStorage.setItem(preference(),e.target.value);
  };
  // Native scheduling can replace this foreground adapter.
  function deliver(message) {
    if(window.Notification?.permission==='granted') {
      try { new Notification('Travelog',{body:message}); return; } catch {}
    }
    if(panel.open) $('#tg-error').textContent=message;
    else window.TravelogApp.showToast(message);
  }
  async function tick() {
    if(!user || busy || document.hidden) return;
    const token=version;
    const session=(await api.getClient().auth.getSession()).data.session;
    if(token!==version) return;
    if(session?.user.id!==user) return clearAccount();
    const rows=await rpc('list');
    if(token!==version || busy) return;
    const changed=JSON.stringify(groups)!==JSON.stringify(rows);
    groups=rows;
    for(const g of rows) for(const e of g.meetings || []) {
      const left=Math.ceil((Date.parse(e.at_time)-Date.now())/60000);
      const key=preference()+e.id+e.at_time;
      if(left>0 && left<=reminder() && !localStorage.getItem(key)) {
        deliver(e.place+' 모임까지 '+left+'분 남았습니다.');
        localStorage.setItem(key,'1');
      }
    }
    if(!panel.open) return;
    if(!group) { if(changed && page==='여행그룹') list(); return; }
    const id=group.id;
    if(!rows.some(g=>g.id===id && g.state==='accepted')) return list();
    const watching=()=>page==='그룹 상세' && ['채팅','일정'].includes(tab);
    if(!watching()) return;
    const data=await rpc('detail',{gid:id});
    if(token!==version || busy || group?.id!==id || !watching()) return;
    const input=$('input'), draft=input?.value;
    if(input && input===document.activeElement) {
      const log=$('#tg-log');
      if(JSON.stringify(events)!==JSON.stringify(data.events)) {
        const bottom=log.scrollHeight-log.clientHeight-log.scrollTop<16;
        events=data.events;
        log.innerHTML=chat();
        if(bottom) log.scrollTop=log.scrollHeight;
        panel.dataset.minute='';
      }
      return;
    }
    const scroll=$('section').scrollTop;
    const minute=String(Math.floor(Date.now()/60000));
    if(JSON.stringify(events)===JSON.stringify(data.events) && JSON.stringify(members)===JSON.stringify(data.members)
      && panel.dataset.minute===minute) return;
    panel.dataset.minute=minute;
    ({members,events,owned}=data);
    detail();
    if(draft) $('input').value=draft;
    $('section').scrollTop=scroll;
  }
  setInterval(()=>tick().catch(()=>{}),15000);
  function resize() {
    panel.style.height=Math.min(780,(window.visualViewport?.height || innerHeight)-16)+'px';
    panel.style.top=(window.visualViewport?.offsetTop || 0)+8+'px';
  }
  window.visualViewport?.addEventListener('resize',resize);
  resize();
})();
