using Microsoft.Win32;
using System.Diagnostics;
using System.Security.Cryptography;
using System.Security.Principal;
using System.Text;
namespace Gatyusha.Fixture;

internal static class WorkerInstaller
{
    static string Key(string root)=>@"Software\Microsoft\Windows\CurrentVersion\Uninstall\GatyushaWorker-"+Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(root)))[..16];
    internal static bool Handle(string[] args)
    {
        var executable=Environment.ProcessPath!;var root=Path.GetDirectoryName(executable)!;
        if(args.Contains("--uninstall")){Registry.LocalMachine.DeleteSubKeyTree(Key(root),false);return true;}
        if(!Path.GetFileName(executable).Contains("WorkerInstaller",StringComparison.OrdinalIgnoreCase))return false;
        ApplicationConfiguration.Initialize();
        var form=new Form{Text="Gatyusha Worker installation acceptance",Width=680,Height=390,StartPosition=FormStartPosition.CenterScreen};
        var title=new Label{Left=25,Top=20,Width=610,Height=35};var panel=new Panel{Left=25,Top=65,Width=610,Height=200};
        var next=new Button{Name="installer_next",AccessibleName="下一步",Text="下一步",Left=470,Top=280,Width=140};
        var language=new ComboBox{Name="installer_language",AccessibleName="安装语言",Left=10,Top=30,Width=300,DropDownStyle=ComboBoxStyle.DropDownList};language.Items.AddRange(["简体中文","English"]);language.SelectedIndex=0;
        var accept=new CheckBox{Name="installer_accept",AccessibleName="同意测试软件许可",Text="同意测试软件许可（仅为安装流程验收）",Left=10,Top=40,Width=550};
        var directory=new TextBox{Name="installer_directory",AccessibleName="安装目录",Left=10,Top=50,Width=580,Text=Path.Combine(root,"worker-installed")};
        var page=0;string? installed=null;
        void Display(){panel.Controls.Clear();next.Enabled=true;next.AccessibleName=next.Text=page==2?"安装":page==3?"完成":"下一步";title.Text=page==0?"选择安装语言":page==1?"测试许可协议":page==2?"选择安装目录":"安装已经完成";if(page==0)panel.Controls.Add(language);if(page==1){panel.Controls.Add(accept);next.Enabled=accept.Checked;}if(page==2){panel.Controls.Add(new Label{Text="安装目录",Left=10,Top=15,Width=300});panel.Controls.Add(directory);}if(page==3)panel.Controls.Add(new Label{Text="文件和卸载记录已写入。点击完成退出向导并启动应用。",Left=10,Top=40,Width=580,Height=80});}
        accept.CheckedChanged+=(_,_)=>next.Enabled=accept.Checked;
        next.Click+=(_,_)=>{
            if(page==2){
                if(!new WindowsPrincipal(WindowsIdentity.GetCurrent()).IsInRole(WindowsBuiltInRole.Administrator)){MessageBox.Show(form,"需要管理员权限进行安装","安装权限");return;}
                installed=Path.GetFullPath(directory.Text);Directory.CreateDirectory(installed);var target=Path.Combine(installed,"Gatyusha.WorkerApp.exe");File.Copy(executable,target,true);
                using var key=Registry.LocalMachine.CreateSubKey(Key(installed));key.SetValue("DisplayName","Gatyusha Worker installed application");key.SetValue("DisplayVersion","1.0.0");key.SetValue("Publisher","Gatyusha acceptance fixture");key.SetValue("InstallLocation",installed);key.SetValue("DisplayIcon","\""+target+"\",0");key.SetValue("UninstallString","\""+target+"\" --uninstall");key.SetValue("QuietUninstallString","\""+target+"\" --uninstall");File.WriteAllText(Path.Combine(installed,"installation-proof.txt"),"Installed by the interactive wizard at "+DateTimeOffset.UtcNow.ToString("O"));
            }
            if(page==3){Process.Start(new ProcessStartInfo(Path.Combine(installed!,"Gatyusha.WorkerApp.exe")){WorkingDirectory=installed!});form.Close();return;}
            page++;Display();
        };
        form.Controls.AddRange([title,panel,next]);Display();Application.Run(form);return true;
    }
}
