<?php
declare(strict_types=1);

function sentMailConfig(array $c):array {
    $folder=setting('MAIL_SENT_FOLDER');
    if($folder===''){
        $raw=imapRequest($c,'','LIST "" "*"');
        $fallback='';
        foreach(preg_split('/\r?\n/',$raw) as $line){
            if(!preg_match('/^\* LIST \(([^)]*)\) (?:"[^"]*"|NIL) (.+)$/i',$line,$m))continue;
            $name=trim($m[2],'"');
            if(in_array('\\sent',preg_split('/\s+/', strtolower($m[1])),true)){$folder=$name;break;}
            if(in_array(strtolower($name),['sent','sent items','sent messages','inbox.sent'],true))$fallback=$name;
        }
        if($folder==='')$folder=$fallback;
        if($folder==='')$folder='Sent Items';
    }
    $c['request_folder']=$folder;
    return $c;
}
function sentMailList(array $c):array {
    $c=sentMailConfig($c);$ch=curl_init();
    try{
        $raw=imapRequest($c,'','UID SEARCH ALL',$ch);
        $uids=[];
        if(preg_match('/\* SEARCH([^\r\n]*)/',$raw,$m))foreach(preg_split('/\s+/',trim($m[1])) as $uid)if(ctype_digit($uid))$uids[]=$uid;
        $messages=[];
        foreach(array_reverse($uids) as $uid){
            $h=mailHeaders(imapRequest($c,';UID='.$uid.';SECTION=HEADER',null,$ch));
            $messages[]=['uid'=>$uid,'subject'=>mailDecodeHeader($h['subject']??'(без темы)'),'date'=>$h['date']??'','message_id'=>$h['message-id']??'','batch'=>$h['x-procurement-id']??''];
        }
        return ['folder'=>$c['request_folder'],'messages'=>$messages];
    }finally{curl_close($ch);}
}
function sentMailAppend(array $c,string $mime,string $messageId):void {
    $c=sentMailConfig($c);
    if(!preg_match('/^<[^<>\s"\\\\]+>$/D',$messageId))throw new RuntimeException('Не удалось проверить Message-ID отправленного письма.');
    // Some SMTP servers save a copy themselves. Check before appending.
    $raw=imapRequest($c,'','UID SEARCH HEADER Message-ID "'.$messageId.'"');
    if(!preg_match('/\* SEARCH([^\r\n]*)/',$raw,$match))throw new RuntimeException('Не удалось проверить папку отправленных.');
    if(trim($match[1])!=='')return;
    $offset=0;
    $ch=curl_init();
    $options=[
        CURLOPT_URL=>'imaps://'.$c['imap'].':'.$c['imap_port'].'/'.rawurlencode($c['request_folder']),
        CURLOPT_USERNAME=>$c['username'],CURLOPT_PASSWORD=>$c['password'],CURLOPT_LOGIN_OPTIONS=>'AUTH=LOGIN',
        CURLOPT_SSL_VERIFYPEER=>true,CURLOPT_SSL_VERIFYHOST=>2,
        CURLOPT_CONNECTTIMEOUT=>10,CURLOPT_TIMEOUT=>35,CURLOPT_RETURNTRANSFER=>true,
        CURLOPT_UPLOAD=>true,CURLOPT_INFILESIZE=>strlen($mime),
        CURLOPT_READFUNCTION=>static function($ch,$stream,int $length)use($mime,&$offset):string{
            $chunk=substr($mime,$offset,$length);
            $offset+=strlen($chunk);
            return $chunk;
        }
    ];
    if(defined('CURLSSLOPT_NATIVE_CA')&&PHP_OS_FAMILY==='Windows')$options[CURLOPT_SSL_OPTIONS]=CURLSSLOPT_NATIVE_CA;
    if(mailCa()!=='')$options[CURLOPT_CAINFO]=mailCa();
    try{
        curl_setopt_array($ch,$options);
        if(curl_exec($ch)===false)throw new RuntimeException('Письмо отправлено, но IMAP не подтвердил сохранение копии (cURL '.curl_errno($ch).'). Проверьте папку «Отправленные» и права IMAP.');
    }finally{curl_close($ch);}
}
function sentMailRecipients(array $headers):array {
    preg_match_all('/[A-Z0-9.!#$%&\x27*+\/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i',($headers['to']??'').' '.($headers['cc']??''),$matches);
    return array_values(array_unique(array_filter(array_map('strtolower',$matches[0]),static fn($email)=>filter_var($email,FILTER_VALIDATE_EMAIL))));
}
function sentMailBatchCandidate(array $selected,array $candidate):bool {
    if($selected['batch']!==''||$candidate['batch']!=='')return $selected['batch']!==''&&$selected['batch']===$candidate['batch'];
    $date=strtotime($selected['date']);$other=strtotime($candidate['date']);
    return $date!==false&&$other!==false&&abs($date-$other)<=600&&$selected['subject']===$candidate['subject'];
}
function sentMailImport(array $c,string $uid,string $expectedId,?callable $read=null,?callable $list=null):array {
    if(!ctype_digit($uid)||$expectedId==='')throw new RuntimeException('Выберите письмо с идентификатором Message-ID.');
    $sent=$read===null?sentMailConfig($c):null;
    $read??=static function(string $uid)use($sent):array{
        $raw=imapRequest($sent,';UID='.$uid);
        $message=mailMessage($raw);
        $headers=mailHeaders(preg_split('/\r?\n\r?\n/',$raw,2)[0]);
        return $message+['batch'=>$headers['x-procurement-id']??'','recipients'=>sentMailRecipients($headers)];
    };
    $message=$read($uid);
    if($message['message_id']!==$expectedId)throw new RuntimeException('Папка изменилась. Обновите список отправленных.');
    $batch=[$message];
    foreach(($list??'sentMailList')($c)['messages'] as $candidate){
        if($candidate['uid']===$uid||$candidate['message_id']===''||!sentMailBatchCandidate($message,$candidate))continue;
        $other=$read($candidate['uid']);
        if($other['message_id']===$candidate['message_id']&&$other['body']===$message['body']&&$other['subject']===$message['subject'])$batch[]=$other;
    }
    $deliveries=[];$sentAt=strtotime($message['date'])?:time();
    foreach($batch as $item){
        $sentAt=min($sentAt,strtotime($item['date'])?:$sentAt);
        foreach($item['recipients'] as $email)$deliveries[]=['address'=>$email,'status'=>'sent','message_id'=>$item['message_id']];
    }
    $ids=array_column($batch,'message_id');
    return procurementLock($c,static function(array &$state,callable $save)use($message,$expectedId,$deliveries,$ids,$sentAt):array{
        $existing=[];
        foreach($state['campaigns'] as $id=>$campaign){
            $matches=in_array($campaign['sent_message_id']??null,$ids,true)||array_intersect($ids,array_column($campaign['deliveries'],'message_id'));
            if(!$matches&&$campaign['status']!=='draft'&&$campaign['subject']===$message['subject']&&str_contains($message['subject'],'[ЗКП-'.$id.']'))$matches=true;
            if(!$matches)continue;
            if(empty($campaign['external_sent']))return ['id'=>$id];
            $existing[]=$id;
        }
        $id=$existing[0]??'sent-'.hash('sha256',$expectedId);
        $campaign=$state['campaigns'][$id]??[
            'brief'=>$message['body'],'subject'=>$message['subject'],'body'=>$message['body'],
            'created_at'=>time(),'sent_at'=>$sentAt,'status'=>'sent','suppliers'=>[],
            'deliveries'=>[],'messages'=>[],'external_sent'=>true,'sent_message_id'=>$expectedId,
            'uid_min'=>0,'ranking'=>null,'ranking_error'=>null,'ranking_dirty'=>false,'ranking_next'=>0
        ];
        foreach(array_slice($existing,1) as $otherId){
            $other=$state['campaigns'][$otherId];
            $campaign['messages']+=$other['messages'];
            $deliveries=array_merge($deliveries,$other['deliveries']);
            unset($state['campaigns'][$otherId]);
            $campaign['ranking_dirty']=true;$campaign['ranking_next']=0;
        }
        $unique=[];
        foreach(array_merge($campaign['deliveries'],$deliveries) as $delivery)$unique[$delivery['address'].'|'.$delivery['message_id']]=$delivery;
        $campaign['deliveries']=array_values($unique);
        $campaign['suppliers']=array_values(array_unique(array_column($campaign['deliveries'],'address')));
        $campaign['sent_at']=min($campaign['sent_at'],$sentAt);
        $state['campaigns'][$id]=$campaign;
        $save();return ['id'=>$id];
    });
}
function sentMailReplies(array $c,string $id,?callable $request=null):array {
    $request??='imapRequest';
    return procurementLock($c,static function(array &$state,callable $save)use($c,$id,$request):array{
        if(!isset($state['campaigns'][$id]))throw new RuntimeException('Запрос закупки не найден.');
        $campaign=&$state['campaigns'][$id];
        if(empty($campaign['external_sent']))return ['found'=>0];
        $ch=curl_init();$found=0;
        try{
            $raw=$request($c,'','UID SEARCH SINCE '.gmdate('d-M-Y',$campaign['sent_at']),$ch);
            if(!preg_match('/\* SEARCH([^\r\n]*)/',$raw,$m))throw new RuntimeException('Не удалось получить список ответов.');
            $uids=array_filter(preg_split('/\s+/',trim($m[1])), 'ctype_digit');
            sort($uids,SORT_NUMERIC);
            foreach($uids as $uid){
                $h=mailHeaders($request($c,';UID='.$uid.';SECTION=HEADER',null,$ch));
                $match=procurementMatch($h,(int)$uid,[$id=>$campaign],$c['address']);
                if(!$match)continue;
                $key=hash('sha256',($h['message-id']??'').'|'.$uid);
                if(isset($campaign['messages'][$key]))continue;
                try{$message=mailMessage($request($c,';UID='.$uid,null,$ch));}
                catch(RuntimeException $e){
                    if(!str_contains($e->getMessage(),'5 МБ'))throw $e;
                    $message=['subject'=>mailDecodeHeader($h['subject']??''),'from'=>mailDecodeHeader($h['from']??''),'date'=>$h['date']??'','message_id'=>$h['message-id']??'','body'=>'','attachments'=>['Письмо превышает 5 МБ']];
                }
                foreach($campaign['messages'] as $old)if($message['message_id']!==''&&$old['message_id']===$message['message_id'])continue 2;
                $message+=['supplier'=>$match['supplier'],'match'=>$match['match'],'received_at'=>time(),'status'=>'pending','analysis'=>null,'analysis_error'=>null,'retry_at'=>0];
                if(trim($message['body'])===''||strlen($message['body'])>24000){$message['status']='unsupported';$message['analysis_error']='Нет подходящего текста для анализа.';}
                $campaign['messages'][$key]=$message;$found++;$save();
            }
            return ['found'=>$found,'message'=>$found?'Найдено ответов: '.$found:'Новых ответов нет.'];
        }finally{curl_close($ch);}
    });
}
