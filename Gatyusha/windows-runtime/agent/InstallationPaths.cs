namespace Gatyusha.Windows;

internal static class InstallationPaths
{
    internal static bool Within(string file,string root)
    {
        var directory=Path.GetFullPath(root).TrimEnd(Path.DirectorySeparatorChar);
        var current=Path.GetFullPath(file);
        if(!current.StartsWith(directory+Path.DirectorySeparatorChar,StringComparison.OrdinalIgnoreCase))return false;
        try{
            while(true){
                if((File.GetAttributes(current)&FileAttributes.ReparsePoint)!=0)return false;
                if(string.Equals(current,directory,StringComparison.OrdinalIgnoreCase))return true;
                current=Path.GetDirectoryName(current)!;
                if(current==null)return false;
            }
        }catch(IOException){return false;}catch(UnauthorizedAccessException){return false;}
    }
}
