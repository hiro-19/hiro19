/* Uses the public Apache-2.0 apksig API, pinned by install-verifier.mjs. */
import com.android.apksig.ApkVerifier;
import java.io.File;
import java.security.MessageDigest;
import java.util.HexFormat;

class VerifyApk {
  static String json(String s) { return "\"" + s.replace("\\", "\\\\").replace("\"", "\\\"").replace("\n", "\\n").replace("\r", "\\r") + "\""; }
  public static void main(String[] args) throws Exception {
    if (args.length != 1) throw new IllegalArgumentException("APK path required");
    var result = new ApkVerifier.Builder(new File(args[0])).build().verify();
    var certs = new java.util.ArrayList<String>();
    for (var cert : result.getSignerCertificates()) certs.add(json(HexFormat.of().formatHex(MessageDigest.getInstance("SHA-256").digest(cert.getEncoded()))));
    var errors = new java.util.ArrayList<String>();
    for (var error : result.getAllErrors()) errors.add(json(error.toString()));
    System.out.println("{\"verified\":" + result.isVerified() + ",\"certificates\":[" + String.join(",", certs) + "],\"errors\":[" + String.join(",", errors) + "],\"v1\":" + result.isVerifiedUsingV1Scheme() + ",\"v2\":" + result.isVerifiedUsingV2Scheme() + ",\"v3\":" + result.isVerifiedUsingV3Scheme() + "}");
  }
}
