import com.android.apksig.ApkSigner;
import java.io.*;
import java.security.*;
import java.security.cert.X509Certificate;
import java.util.List;
// Test-only key and certificate; never used for production APKs.
class SignApk {
 public static void main(String[] a) throws Exception {
  KeyStore k=KeyStore.getInstance("PKCS12");try(InputStream in=new FileInputStream(a[0])){k.load(in,"test-password".toCharArray());}
  var config=new ApkSigner.SignerConfig.Builder("fixture",(PrivateKey)k.getKey("fixture","test-password".toCharArray()),List.of((X509Certificate)k.getCertificate("fixture"))).build();
  new ApkSigner.Builder(List.of(config)).setInputApk(new File(a[1])).setOutputApk(new File(a[2])).setMinSdkVersion(23).setV1SigningEnabled(true).setV2SigningEnabled(true).setV3SigningEnabled(true).setV4SigningEnabled(false).build().sign();
 }
}
