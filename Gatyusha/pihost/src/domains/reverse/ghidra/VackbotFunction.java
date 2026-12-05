import com.google.gson.JsonObject;
import ghidra.app.script.GhidraScript;
import ghidra.app.decompiler.DecompInterface;
import ghidra.app.decompiler.DecompileResults;
import ghidra.app.plugin.core.analysis.AutoAnalysisManager;
import ghidra.program.model.address.Address;
import ghidra.program.model.listing.Function;

/** Import-only, explicit-address analysis. Never run global auto-analysis. */
public final class GatyushaFunction extends GhidraScript {
 @Override public void run() throws Exception {
  String[] args=getScriptArgs();
  if(args.length!=2)throw new IllegalArgumentException("address and receipt nonce required");
  AutoAnalysisManager.getAnalysisManager(currentProgram).setIgnoreChanges(true);
  Address address=toAddr(args[0]);
  var block=currentProgram.getMemory().getBlock(address);
  if(block==null||!block.isExecute()){
   JsonObject error=new JsonObject();error.addProperty("ok",false);error.addProperty("error","ADDRESS_NOT_EXECUTABLE");
   error.addProperty("address","0x"+address);error.addProperty("image_base","0x"+currentProgram.getImageBase());
   System.out.println("GATYUSHA_FUNCTION_RESULT:"+args[1]+":"+error.toString());return;
  }
  Function function=currentProgram.getFunctionManager().getFunctionAt(address);
  if(function==null){
   if(!disassemble(address))throw new IllegalStateException("FUNCTION_DISASSEMBLY_FAILED");
   function=createFunction(address,null);
  }
  if(function==null)throw new IllegalStateException("FUNCTION_CREATION_FAILED");
  DecompInterface decompiler=new DecompInterface();
  try {
   if(!decompiler.openProgram(currentProgram))throw new IllegalStateException("DECOMPILER_OPEN_FAILED");
   DecompileResults result=decompiler.decompileFunction(function,60,monitor);
   if(!result.decompileCompleted()||result.getDecompiledFunction()==null)throw new IllegalStateException("FUNCTION_DECOMPILE_FAILED: "+result.getErrorMessage());
   String code=result.getDecompiledFunction().getC();
   JsonObject output=new JsonObject();
   output.addProperty("ok",true);output.addProperty("provider","ghidra_targeted_function");
   output.addProperty("address","0x"+function.getEntryPoint());output.addProperty("image_base","0x"+currentProgram.getImageBase());
   output.addProperty("name",function.getName());output.addProperty("signature",function.getSignature().toString());
   output.addProperty("pseudocode",code.substring(0,Math.min(code.length(),262144)));
   output.addProperty("pseudocode_truncated",code.length()>262144);
   output.addProperty("whole_program_analysis_complete",false);
   System.out.println("GATYUSHA_FUNCTION_RESULT:"+args[1]+":"+output.toString());
  }finally{decompiler.dispose();}
 }
}
