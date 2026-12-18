<?php
declare(strict_types=1);
require dirname(__DIR__).'/src/client.php';
function check(bool $ok,string $label):void {if(!$ok)throw new LogicException($label);echo "PASS: $label\n";}
check(str_contains(apiCertificateHint([['Issuer'=>'O = AO Kaspersky Lab, CN = Kaspersky Endpoint Security Personal Certification Authority U']]),'Kaspersky'),'TLS inspection identified without trusting its certificate');
check(str_contains(apiCertificateHint([]),'API_CA_BUNDLE'),'generic missing chain keeps CA guidance');
check(!str_contains(apiCertificateHint([['Issuer'=>'CN = Russian Trusted Sub CA']]),'Kaspersky'),'normal provider chain is not classified as inspection');
