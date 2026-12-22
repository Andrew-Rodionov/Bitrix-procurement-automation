'use strict';
const boot=JSON.parse(document.querySelector('#boot').textContent);
const $=selector=>document.querySelector(selector);
let connected=boot.connected,activeId='',draftId='',state=null,busy=false,polling=false,processing=false,shuttingDown=false,lastSuppliers='',renderedCampaign='';
let sentMessages=[],selectedSuppliers=new Set();
let sentLoading=false,lastSentRefresh=0;
function cleanSubject(subject){return (subject||'').replace(/\s*\[ЗКП-[a-f0-9]{16}\]/gi,'').trim();}
function supplierName(email){
    const company=state?.suppliers.find(s=>s.email.toLowerCase()===email.toLowerCase())?.company;
    return company?email+' — '+company:email;
}
function node(tag,text,parent,className=''){const n=document.createElement(tag);n.textContent=text;n.className=className;parent.append(n);return n;}
function showError(id,error){const n=$(id);n.textContent=error?.message||'';n.hidden=!error;}
function date(value){return value?new Date(value*1000).toLocaleString('ru-RU'):'—';}
async function request(endpoint,action,values={}){
    if(shuttingDown&&endpoint!=='shutdown.php')throw new Error('Работа проекта завершается.');
    const body=new FormData();body.set('csrf',boot.csrf);body.set('action',action);
    for(const [key,value] of Object.entries(values))body.set(key,value);
    const response=await fetch(endpoint,{method:'POST',body});const raw=await response.text();
    let data;try{data=JSON.parse(raw);}catch{throw new Error('Сервер вернул неполный ответ. Проверьте журнал PHP.');}
    if(response.status===401){connected=false;accountView();showError('#login-error',new Error(data.error||'Войдите в почту снова.'));}
    if(!response.ok||!Object.hasOwn(data,'result'))throw new Error(data.error||'Не удалось выполнить запрос.');
    return data.result;
}
async function api(action,values={}){const data=await request('procurement.php',action,values);if(data.busy)throw new Error(data.message);return data;}
function accountView(){
    $('#login-form').hidden=connected;$('#account').hidden=!connected;$('#workspace').hidden=!connected;
    $('#address').textContent=boot.address;
}
$('#login-form').onsubmit=async event=>{
    event.preventDefault();const button=event.currentTarget.querySelector('button');button.disabled=true;showError('#login-error',null);
    try{const form=event.currentTarget;const data=await request('mail.php','login',Object.fromEntries(new FormData(form)));
        form.elements.password.value='';connected=true;boot.address=data.address;accountView();await loadStatus();await loadSent();
    }catch(e){showError('#login-error',e);}finally{button.disabled=false;}
};
$('#logout').onclick=async()=>{
    $('#logout').disabled=true;
    try{await request('mail.php','logout');connected=false;state=null;activeId='';draftId='';renderedCampaign='';lastSuppliers='';sentMessages=[];selectedSuppliers.clear();window.sentDraftCompleted=false;
        for(const id of ['#brief','#body','#subject'])$(id).value='';
        $('#send-status').replaceChildren();$('#campaign-result').replaceChildren();$('#original-content').replaceChildren();$('#original-dialog').close();accountView();}
    catch(e){showError('#login-error',e);}finally{$('#logout').disabled=false;}
};
function suppliersView(suppliers){
    const fingerprint=JSON.stringify(suppliers);
    if(lastSuppliers===fingerprint)return;
    lastSuppliers=fingerprint;
    const list=$('#suppliers');list.replaceChildren();
    for(const entry of suppliers){
        const address=entry.email;
        const label=node('label','',list,'supplier');
        const checkbox=document.createElement('input');checkbox.type='checkbox';checkbox.value=address;checkbox.name='supplier';checkbox.checked=selectedSuppliers.has(address);
        checkbox.onchange=()=>{if(checkbox.checked)selectedSuppliers.add(address);else selectedSuppliers.delete(address);supplierCount();};
        const info=node('span',(entry.company?entry.company+' · ':'')+address,label);
        if(entry.description)node('small',entry.description,info,'note supplier-description');
        label.prepend(checkbox);
    }
    supplierCount();
}
function supplierCount(){
    $('#supplier-count').textContent='Выбрать из справочника · выбрано '+selectedSuppliers.size;
    $('#send-selected').disabled=busy||!selectedSuppliers.size||!$('#subject').value.trim()||!$('#body').value.trim();
}
$('#subject').addEventListener('input',supplierCount);
$('#body').addEventListener('input',supplierCount);
$('#supplier-form').onsubmit=async event=>{
    event.preventDefault();
    const form=event.currentTarget, values=Object.fromEntries(new FormData(form));
    try{const result=await api('supplier_save',values);selectedSuppliers.add(result.supplier.email);lastSuppliers='';form.reset();await loadStatus();supplierCount();}
    catch(e){showError('#send-error',e);}
};
function draftView(campaign){
    if(!campaign||campaign.status!=='draft'){
        draftId='';supplierCount();return;
    }
    draftId=campaign.id;$('#subject').value=cleanSubject(campaign.subject);$('#body').value=campaign.body;supplierCount();
}
function attributes(attributes,parent){
    if(!attributes?.length)return;
    const table=node('table','',parent);
    for(const attr of attributes){const row=node('tr','',table);node('td',attr.label,row);const cell=node('td',attr.value,row);
        if(attr.quote){const details=node('details','',cell);node('summary','Цитата',details);node('blockquote',attr.quote,details);}}
}
function analysisView(analysis,parent){
    const result=analysis?.result;if(!result)return;
    node('p',result.summary,parent);
    for(const warning of result._warnings||[])node('p',warning,parent,'warning');
    for(const item of result.items||[]){node('h3',item.name,parent);attributes(item.attributes,parent);}
    if(result.common_attributes?.length){node('h3','Общие условия',parent);attributes(result.common_attributes,parent);}
    if(result.questions?.length){node('h3','Вопросы для уточнения',parent);const ul=node('ul','',parent);for(const q of result.questions)node('li',q,ul);}
}
async function original(campaignId,messageId){
    try{const message=await api('original',{id:campaignId,message_id:messageId});const target=$('#original-content');target.replaceChildren();
        node('h3',cleanSubject(message.subject),target);node('p',message.from+' · '+message.date,target,'note');node('pre',message.body,target);
        if(message.attachments?.length)node('p','Вложения не анализировались: '+message.attachments.join(', '),target,'warning');
        $('#original-dialog').showModal();
    }catch(e){showError('#refresh-error',e);}
}
$('#close-dialog').onclick=()=>$('#original-dialog').close();
function messageButton(parent,campaignId,messageId,label){const button=node('button',label,parent,'secondary');button.type='button';
    button.onclick=()=>original(campaignId,messageId);return button;}
function renderGroupedFacts(facts,parent,campaign){
    const groups=new Map();
    for(const fact of facts){
        const parts=fact.label.split(/\s+\/\s+/);
        if(parts.length===1&&/^Сценарий\s+[^:]+:/iu.test(fact.label)){
            const colon=fact.label.indexOf(':');parts.splice(0,1,fact.label.slice(0,colon),fact.label.slice(colon+1).trim());
        }
        const group=parts.length>1?parts.shift():'Общие условия';
        const label=parts.join(' / ')||fact.label;
        if(!groups.has(group))groups.set(group,[]);
        groups.get(group).push({fact,label});
    }
    for(const [group,entries] of groups){
        const block=node('section','',parent,'fact-group');
        node('h4',group,block);
        for(const {fact,label} of entries){
            const line=node('div','',block,'fact-line');
            node('strong',label+': ',line);line.append(document.createTextNode(fact.value));
            const evidence=node('details','',line,'fact-evidence');
            node('summary','Источник',evidence);
            node('blockquote',fact.quote,evidence);
            messageButton(evidence,campaign.id,fact.message_id,'Исходное письмо');
        }
    }
}
function renderCampaign(campaign){
    const fingerprint=JSON.stringify([campaign,state?.suppliers]);if(renderedCampaign===fingerprint)return;renderedCampaign=fingerprint;
    const target=$('#campaign-result');target.replaceChildren();if(!campaign){node('p','Пока нет запросов закупки.',target,'muted');return;}
    if(campaign.status==='draft'){node('p','Черновик. Проверьте письмо и выберите поставщиков выше.',target,'muted');return;}
    const outgoing=node('details','',target);node('summary','Отправленный запрос и результаты отправки',outgoing);
    node('h3',cleanSubject(campaign.subject),outgoing);node('pre',campaign.body,outgoing);
    const delivered=campaign.deliveries.filter(d=>d.status==='sent').map(d=>d.address);
    const failed=campaign.deliveries.filter(d=>['failed','not_sent'].includes(d.status)).map(d=>d.address);
    const unknown=campaign.deliveries.filter(d=>d.status==='unknown').map(d=>d.address);
    if(delivered.length)node('p','Письмо отправлено на адреса: '+delivered.join(', '),outgoing,'success');
    if(failed.length)node('p','Ошибка отправки: '+failed.join(', '),outgoing,'error');
    if(unknown.length)node('p','Отправка не подтверждена: '+unknown.join(', '),outgoing,'warning');
    const copyErrors=campaign.deliveries.filter(d=>d.sent_copy_error).map(d=>d.address);
    if(copyErrors.length)node('p','Не сохранены копии: '+copyErrors.join(', '),outgoing,'warning');
    if(!campaign.messages.length)node('p','Ответов поставщиков ещё нет.',target,'muted');
    const pending=campaign.messages.filter(m=>m.status==='pending').length,errors=campaign.messages.filter(m=>m.status==='error').length;
    if(pending)node('p','Ожидают анализа: '+pending+'. Результаты появятся автоматически.',target,'note');
    if(errors)node('p','Не удалось проанализировать писем: '+errors+'. Причины указаны ниже; можно повторить анализ.',target,'warning');
    if(campaign.ranking_error)node('p','Не удалось обновить сравнение: '+campaign.ranking_error,target,'error');
    const ranking=campaign.ranking?.result;
    const top=node('details','',target,'result-panel');top.open=true;
    node('summary','Топ лучших предложений',top);
    const distinct=new Set(campaign.messages.filter(m=>m.status==='analyzed'&&m.analysis?.result?.items?.length).map(m=>m.supplier.toLowerCase()));
    if(distinct.size<2){node('p',distinct.size===1?'Получено одно предложение. Сравнение не требуется.':'Для сравнения нужны предложения минимум двух поставщиков.',top,'muted');}
    else if(ranking?.top?.length){
        const wrap=node('div','',top,'table-scroll'),table=node('table','',wrap,'comparison');
        const head=node('tr','',table);for(const label of ['Место','Поставщик','Ключевые условия','Что уточнить'])node('th',label,head);
        ranking.top.forEach((entry,index)=>{
            const row=node('tr','',table);node('td',String(index+1),row);node('td',supplierName(entry.supplier),row);
            const facts=node('td','',row);
            renderGroupedFacts(entry.facts,facts,campaign);
            const risks=node('td','',row);for(const risk of entry.risks)node('p',risk,risks);
            if(!entry.risks.length)node('p','Нет отмеченных вопросов',risks,'note');
        });
        node('h3','Вывод',top);node('p',ranking.summary,top);
        for(const entry of ranking.top)node('p',entry.supplier+' — '+entry.reason,top);
        for(const note of ranking.limitations)node('p',note,top,'warning');
        if(campaign.ranking_dirty||pending||errors)node('p','Сравнение будет обновлено после анализа остальных ответов.',top,'warning');
    }else node('p',ranking?'Нет подходящих предложений для сравнения.':'Сравнение пока не готово.',top,'muted');
    const all=node('details','',target,'result-panel');node('summary','Отчёт ('+campaign.messages.length+' писем)',all);all.open=true;
    if(!campaign.messages.length)node('p','Отчёт появится после получения ответов.',all,'muted');
    const supplierNumbers=new Map();
    for(const message of campaign.messages){
        const key=message.supplier.toLowerCase();
        if(!supplierNumbers.has(key))supplierNumbers.set(key,supplierNumbers.size+1);
        const row=node('section','',all,'message-row');node('h3',supplierNumbers.get(key)+'. '+supplierName(message.supplier)+' · '+cleanSubject(message.subject),row);
        const statuses={pending:'Ожидает анализа',analyzed:'Проанализировано',error:'Ошибка анализа',unsupported:'Нужна отдельная обработка'};
        node('p',(statuses[message.status]||message.status)+' · '+message.date,row,'tag');
        if(message.match==='sender')node('p',message.ambiguous?'Адрес участвует в нескольких закупках. Письмо отнесено к последнему запросу: проверьте связь.':'Выбрано по адресу поставщика. Проверьте, что ответ относится к этой закупке.',row,'warning');
        if(message.match!=='sender')node('p','Выбрано как ответ на отправленный запрос.',row,'note');
        if(message.analysis_error)node('p',message.analysis_error,row,'error');
        if(message.attachments?.length)node('p','Вложения не анализировались: '+message.attachments.join(', '),row,'warning');
        messageButton(row,campaign.id,message.id,'Показать исходное письмо');
        if(message.analysis)reportView(message.analysis,row);
    }
}
function reportView(analysis,parent){
    const result=analysis.result;if(!result)return;
    node('p',result.summary,parent);
    const items=result.items||[],common=result.common_attributes||[];
    const price=/цен|стоимост|сумм/i,deadline=/срок|достав|отгруз/i,quantity=/количеств|объ[её]м/i;
    const find=(attrs,pattern)=>attrs.filter(a=>pattern.test(a.label)).map(a=>a.value).join(' · ');
    const separate=items.some(i=>find(i.attributes||[],price)||find(i.attributes||[],deadline));
    const total=common.filter(a=>/комплект/i.test(a.label+' '+a.value)&&price.test(a.label));
    if(!total.length&&/комплект/i.test(result.summary||'')){
        total.push(...common.filter(a=>/общ|итого|полн/i.test(a.label)&&price.test(a.label)));
    }
    const service=items.length===1&&/услуг|работ|монтаж|ремонт|обслуживан/i.test(items[0].name);
    if(items.length>1&&total.length&&!separate){
        node('h3','Комплект',parent);for(const a of total)node('p',a.label+': '+a.value,parent);
        const ul=node('ul','',parent);for(const item of items)node('li',item.name+(find(item.attributes||[],quantity)?' — '+find(item.attributes,quantity):''),ul);
    }else if(items.length>=3||(items.length===2&&separate)){
        const wrap=node('div','',parent,'table-scroll'),table=node('table','',wrap);const head=node('tr','',table);
        for(const title of ['Позиция','Количество','Цена','Срок'])node('th',title,head);
        for(const item of items){const row=node('tr','',table);node('td',item.name,row);for(const pattern of [quantity,price,deadline])node('td',find(item.attributes||[],pattern)||'Не указано отдельно',row);}
    }else{
        for(const item of items){const card=node('div','',parent,'offer');node('h3',item.name,card);
            if(service){const scope=(item.attributes||[]).filter(a=>/объ[её]м|перечень|описание|состав/i.test(a.label));for(const a of scope)node('p',a.value,card);}
            for(const [label,pattern] of [['Количество / объём',quantity],['Цена',price],['Срок',deadline]])node('p',label+': '+(find(item.attributes||[],pattern)||find(common,pattern)||'Не указано'),card);
        }
    }
    if(common.length){node('h3','Общие условия',parent);attributes(common,parent);}
    const full=node('details','',parent);node('summary','Все характеристики и вопросы',full);analysisView(analysis,full);
}
async function loadSent(){
    if(sentLoading)return;
    sentLoading=true;lastSentRefresh=Date.now();
    try{const result=await api('sent_list');sentMessages=result.messages;$('#sent-status').textContent='Папка '+result.folder+' · писем '+sentMessages.length;await loadStatus();}
    catch(e){$('#sent-status').textContent=e.message;}finally{sentLoading=false;}
}
async function restoreSentBatch(campaign){
    const message=sentMessages.find(m=>m.message_id===campaign.sent_message_id);
    if(!message)return;
    const result=await api('sent_import',{uid:message.uid,message_id:message.message_id});
    if(result.id)activeId=result.id;
}
async function loadStatus(){
    if(!connected||shuttingDown)return;const data=await api('status');if(!connected||shuttingDown)return;state=data;suppliersView(data.suppliers);
    $('#worker-status').textContent=data.background_enabled?(data.worker_running?'Фоновая проверка включена · каждые 10 минут.':'Фоновый обработчик не запущен. Перезапустите проект через start.ps1; открытая страница также проверяет почту по расписанию.'):'Для включения фоновой проверки выйдите из почты и войдите снова.';
    const select=$('#campaign-select');select.replaceChildren();
    const sent=data.campaigns.filter(c=>c.status!=='draft');
    node('option','Выберите отправленное письмо',select).value='';
    const listed=new Set();const listedBatches=new Set();
    for(const message of sentMessages){
        const existing=sent.find(c=>c.sent_message_id===message.message_id||c.deliveries.some(d=>d.message_id===message.message_id)||(c.subject===message.subject&&c.subject.includes('[ЗКП-')));
        if(existing){
            if(!listed.has(existing.id))node('option',cleanSubject(message.subject),select).value=existing.id;
            listed.add(existing.id);
        }else if(!message.batch||!listedBatches.has(message.batch))node('option',cleanSubject(message.subject)+' · '+message.date,select).value='mail:'+message.uid;
        if(message.batch)listedBatches.add(message.batch);
    }
    for(const campaign of sent)if(!listed.has(campaign.id))node('option',cleanSubject(campaign.subject)+' (локальная история)',select).value=campaign.id;
    if(!sent.some(c=>c.id===activeId))activeId=sent[0]?.id||'';
    select.value=activeId;renderCampaign(sent.find(c=>c.id===activeId));
    const current=sent.find(c=>c.id===activeId);
    $('#refresh-status').textContent=current?.messages.length?'Ответы по выбранной закупке: '+current.messages.length:'Ответов по выбранной закупке ещё нет.';
    const next=data.last_check&&data.next_check?Math.min(data.next_check,data.last_check+600):data.next_check;
    $('#check-time').textContent='Последняя проверка: '+date(data.last_check)+' · Следующая: '+date(next);
    showError('#refresh-error',data.check_error?new Error(data.check_error):null);
    $('#retry').hidden=!data.campaigns.some(c=>c.ranking_error||c.messages.some(m=>m.status==='error'));
}
$('#campaign-select').onchange=async()=>{
    const value=$('#campaign-select').value;
    try{
        if(value.startsWith('mail:')){
            const message=sentMessages.find(m=>'mail:'+m.uid===value);
            const result=await api('sent_import',{uid:message.uid,message_id:message.message_id});activeId=result.id;
            await loadStatus();await api('sent_replies',{id:activeId});await loadStatus();await drain();
        }else{activeId=value;let current=state?.campaigns.find(c=>c.id===activeId);if(current?.external_sent){await restoreSentBatch(current);await api('sent_replies',{id:activeId});await loadStatus();await drain();current=state?.campaigns.find(c=>c.id===activeId);}renderCampaign(current);$('#refresh-status').textContent=current?.messages.length?'Ответы по выбранной закупке: '+current.messages.length:'Ответов по выбранной закупке ещё нет.';}
    }catch(e){showError('#refresh-error',e);}
};
$('#compose-form').onsubmit=async event=>{
    event.preventDefault();if(busy)return;busy=true;const button=event.currentTarget.querySelector('button');button.disabled=true;button.textContent='ИИ готовит письмо…';showError('#compose-error',null);
    try{const data=await api('compose',{brief:$('#brief').value});window.sentDraftCompleted=false;draftView(data.campaign);await loadStatus();}
    catch(e){showError('#compose-error',e);}finally{busy=false;button.disabled=false;button.textContent='Сформировать письмо';}
};
$('#send-form').onsubmit=async event=>{
    event.preventDefault();if(busy)return;
    if(!$('#subject').reportValidity()||!$('#body').reportValidity())return;
    const suppliers=[...selectedSuppliers];
    if(!suppliers.length){showError('#send-error',new Error('Выберите хотя бы одного поставщика.'));return;}
    busy=true;const button=event.currentTarget.querySelector('button[type=submit]');button.disabled=true;showError('#send-error',null);
    $('#send-status').textContent='Отправляем каждому поставщику отдельное письмо…';
    try{
        if(!draftId){const draft=await api('manual_draft',{subject:$('#subject').value,body:$('#body').value});draftId=draft.campaign.id;}
        const data=await api('send',{id:draftId,suppliers:JSON.stringify(suppliers),subject:$('#subject').value,body:$('#body').value});
        $('#send-status').replaceChildren();
        if(data.deliveries.some(d=>d.status==='sent')){
            node('p','Письма приняты почтовыми серверами',$('#send-status'),'success');
        }
        for(const d of data.deliveries){
            if(d.status==='unknown'){
                node('p','Отправка не подтверждена: '+d.address,$('#send-status'),'error');
            }else if(d.status!=='sent'){
                node('p','Не отправлено: '+d.address,$('#send-status'),'error');
            }else if(d.sent_copy_error){
                node('p','Не удалось сохранить копию в «Отправленных»: '+d.address,$('#send-status'),'warning');
            }
        }
        activeId=draftId;window.sentDraftCompleted=true;draftView(null);await loadStatus();await loadSent();
    }catch(e){showError('#send-error',e);}finally{busy=false;supplierCount();}
};
async function drain(){
    if(processing||!connected||shuttingDown)return;processing=true;
    try{for(let i=0;i<80&&connected&&!shuttingDown;i++){const data=await request('procurement.php','process');if(data.busy)break;await loadStatus();if(!data.worked)break;}}
    finally{processing=false;}
}
async function refresh(){
    if(busy||processing||!connected)return;busy=true;$('#refresh').disabled=true;showError('#refresh-error',null);$('#refresh-status').textContent='Проверяем новые письма…';
    try{await loadSent();await api('refresh');const current=state?.campaigns.find(c=>c.id===activeId);if(current?.external_sent){await restoreSentBatch(current);await api('sent_replies',{id:activeId});}await loadStatus();await drain();}
    catch(e){showError('#refresh-error',e);}finally{busy=false;$('#refresh').disabled=false;}
}
$('#refresh').onclick=refresh;
$('#retry').onclick=async()=>{if(busy||processing)return;busy=true;$('#retry').disabled=true;showError('#refresh-error',null);
    try{await api('retry');await drain();}catch(e){showError('#refresh-error',e);}finally{busy=false;$('#retry').disabled=false;}};
$('#manual-form').onsubmit=async event=>{
    event.preventDefault();const button=event.currentTarget.querySelector('button');button.disabled=true;showError('#manual-error',null);$('#manual-result').replaceChildren();
    try{const data=await fetch('analyze.php',{method:'POST',body:new URLSearchParams({csrf:boot.csrf,letter:$('#manual-letter').value})}).then(r=>r.json());
        if(data.error)throw new Error(data.error);if(data.result)analysisView(data,$('#manual-result'));else throw new Error(data.format_error||data.warning);}
    catch(e){showError('#manual-error',e);}finally{button.disabled=false;}
};
async function poll(){
    if(!connected||busy||processing||polling||shuttingDown)return;polling=true;
    try{await loadStatus();if(Date.now()-lastSentRefresh>=600000)await loadSent();if(!state.worker_running){
        if(state.next_check&&Math.min(state.next_check,(state.last_check||0)+600)<=Date.now()/1000){polling=false;await refresh();}
        else await drain();
    }}catch(e){showError('#refresh-error',e);}finally{polling=false;}
}
accountView();if(connected){poll();loadSent();}setInterval(poll,20000);

$('#shutdown').onclick=async()=>{
    if(shuttingDown)return;shuttingDown=true;showError('#shutdown-error',null);
    const controls=[...document.querySelectorAll('button,input,textarea,select')].map(n=>[n,n.disabled]);
    for(const [control] of controls)control.disabled=true;
    const status=$('#shutdown-status');status.hidden=false;status.textContent='Завершаем работу…';
    try{
        const data=await request('shutdown.php','stop');status.textContent=data.message;
        let stopped=false;
        for(let attempt=0;attempt<20;attempt++){
            await new Promise(resolve=>setTimeout(resolve,400));
            try{await fetch('index.php',{cache:'no-store',signal:AbortSignal.timeout(1500)});}
            catch(e){if(e.name!=='TimeoutError'&&e.name!=='AbortError'){stopped=true;break;}}
        }
        if(!stopped)throw new Error('Сайт пока отвечает. Не удалось подтвердить остановку. Попробуйте ещё раз.');
        connected=false;$('#original-dialog').close();
        document.querySelector('main').classList.add('is-stopped');
        $('#shutdown').textContent='Работа завершена';
        status.textContent='Сайт остановлен. Для повторного открытия запустите проект снова.';
    }catch(e){
        shuttingDown=false;for(const [control,disabled] of controls)control.disabled=disabled;
        status.hidden=true;showError('#shutdown-error',e);
    }
};
