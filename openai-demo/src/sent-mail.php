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
            $messages[]=['uid'=>$uid,'subject'=>mailDecodeHeader($h['subject']??'(без темы)'),'date'=>$h['date']??'','message_id'=>$h['message-id']??''];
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
function sentMailImport(array $c,string $uid,string $expectedId):array {
    if(!ctype_digit($uid)||$expectedId==='')throw new RuntimeException('Выберите письмо с идентификатором Message-ID.');
    $sent=sentMailConfig($c);
    $raw=imapRequest($sent,';UID='.$uid);
    $message=mailMessage($raw);
    $headers=mailHeaders(preg_split('/\r?\n\r?\n/',$raw,2)[0]);
    preg_match_all('/[A-Z0-9.!#$%&\x27*+\/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i',($headers['to']??'').' '.($headers['cc']??''),$matches);
    $recipients=array_values(array_unique(array_filter(array_map('strtolower',$matches[0]),static fn($email)=>filter_var($email,FILTER_VALIDATE_EMAIL))));
    if($message['message_id']!==$expectedId)throw new RuntimeException('Папка изменилась. Обновите список отправленных.');
    return procurementLock($c,static function(array &$state,callable $save)use($message,$expectedId,$recipients):array{
        foreach($state['campaigns'] as $id=>$campaign){
            if(($campaign['sent_message_id']??null)===$expectedId)return ['id'=>$id];
            foreach($campaign['deliveries'] as $delivery)if(($delivery['message_id']??null)===$expectedId)return ['id'=>$id];
            if($campaign['status']!=='draft'&&$campaign['subject']===$message['subject']&&str_contains($message['subject'],'[ЗКП-'.$id.']'))return ['id'=>$id];
        }
        $id='sent-'.hash('sha256',$expectedId);
        $state['campaigns'][$id]=[
            'brief'=>$message['body'],'subject'=>$message['subject'],'body'=>$message['body'],
            'created_at'=>time(),'sent_at'=>strtotime($message['date'])?:time(),'status'=>'sent','suppliers'=>$recipients,
            'deliveries'=>array_map(static fn($email)=>['address'=>$email,'status'=>'sent','message_id'=>$expectedId],$recipients),'messages'=>[],'external_sent'=>true,'sent_message_id'=>$expectedId,
            'uid_min'=>0,'ranking'=>null,'ranking_error'=>null,'ranking_dirty'=>false,'ranking_next'=>0
        ];
        $save();return ['id'=>$id];
    });
}
function sentMailReplies(array $c,string $id):array {
    return procurementLock($c,static function(array &$state,callable $save)use($c,$id):array{
        if(!isset($state['campaigns'][$id]))throw new RuntimeException('Запрос закупки не найден.');
        $campaign=&$state['campaigns'][$id];
        if(empty($campaign['external_sent']))return ['found'=>0];
        $ch=curl_init();$found=0;
        try{
            $raw=imapRequest($c,'','UID SEARCH SINCE '.gmdate('d-M-Y',$campaign['sent_at']),$ch);
            if(preg_match('/\* SEARCH([^\r\n]*)/',$raw,$m))foreach(preg_split('/\s+/',trim($m[1])) as $uid){
                if(!ctype_digit($uid))continue;
                $h=mailHeaders(imapRequest($c,';UID='.$uid.';SECTION=HEADER',null,$ch));
                $match=procurementMatch($h,(int)$uid,[$id=>$campaign],$c['address']);
                if(!$match)continue;
                $key=hash('sha256',($h['message-id']??'').'|'.$uid);
                if(isset($campaign['messages'][$key]))continue;
                $message=mailMessage(imapRequest($c,';UID='.$uid,null,$ch));
                foreach($campaign['messages'] as $old)if($message['message_id']!==''&&$old['message_id']===$message['message_id'])continue 2;
                $message+=['supplier'=>$match['supplier'],'match'=>$match['match'],'received_at'=>time(),'status'=>'pending','analysis'=>null,'analysis_error'=>null,'retry_at'=>0];
                if(trim($message['body'])===''||strlen($message['body'])>24000){$message['status']='unsupported';$message['analysis_error']='Нет подходящего текста для анализа.';}
                $campaign['messages'][$key]=$message;$found++;$save();
            }
            return ['found'=>$found,'message'=>$found?'Найдено ответов: '.$found:'Новых ответов нет.'];
        }finally{curl_close($ch);}
    });
}
