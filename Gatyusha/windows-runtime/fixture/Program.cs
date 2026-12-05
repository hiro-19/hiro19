using System.IO;
namespace Gatyusha.Fixture;
internal static class Program{
 [STAThread]static void Main(string[] args){if(WorkerInstaller.Handle(args))return;ApplicationConfiguration.Initialize();var root=Path.GetDirectoryName(Environment.ProcessPath)!;var data=Path.Combine(root,"saved-text.txt");var form=new Form{Text="Gatyusha Windows lifecycle acceptance fixture",Width=700,Height=400,StartPosition=FormStartPosition.CenterScreen};var label=new Label{Text="真实Windows UIA与中文输入验收",AutoSize=true,Left=30,Top=30};var input=new TextBox{AccessibleName="测试文字",Name="fixture_input",Left=30,Top=80,Width=500,Text=File.Exists(data)?File.ReadAllText(data):""};var state=new Label{Text="等待保存",AutoSize=true,Left=30,Top=190};var save=new Button{AccessibleName="保存文字",Name="fixture_save",Text="保存文字",Left=30,Top=130,Width=150};save.Click+=(_,_)=>{File.WriteAllText(data,input.Text);state.Text="已保存："+input.Text;};form.Controls.AddRange([label,input,save,state]);Application.Run(form);}
}
