//! Exact installed GUI writer factory; no arbitrary executable/args/env.
use crate::workspace_gate::native_location::PinnedBundleFile;
use std::{ffi::c_void,fs::File,io::{self,Read,Seek},os::windows::process::CommandExt,
    path::{Path,PathBuf},process::Command,ptr::null_mut};

type Handle = *mut c_void;
#[link(name="bcrypt")]
extern "system" {
    fn BCryptOpenAlgorithmProvider(out:*mut Handle,id:*const u16,implementation:*const u16,flags:u32)->i32;
    fn BCryptCloseAlgorithmProvider(alg:Handle,flags:u32)->i32;
    fn BCryptCreateHash(alg:Handle,out:*mut Handle,object:*mut u8,n:u32,secret:*const u8,s:u32,flags:u32)->i32;
    fn BCryptHashData(h:Handle,data:*const u8,len:u32,flags:u32)->i32;
    fn BCryptFinishHash(h:Handle,out:*mut u8,len:u32,flags:u32)->i32;
    fn BCryptDestroyHash(h:Handle)->i32;
}
struct Algorithm(Handle);
impl Drop for Algorithm { fn drop(&mut self){if !self.0.is_null(){unsafe{BCryptCloseAlgorithmProvider(self.0,0);}}} }
struct Hash(Handle);
impl Drop for Hash { fn drop(&mut self){if !self.0.is_null(){unsafe{BCryptDestroyHash(self.0);}}} }
fn refused()->io::Error{io::Error::new(io::ErrorKind::PermissionDenied,"Unverified installed Tesseract package")}
fn check(status:i32)->io::Result<()>{if status==0{Ok(())}else{Err(refused())}}
fn digest(file:&File)->io::Result<String>{
    let mut alg=Algorithm(null_mut());
    let sha="SHA256\0".encode_utf16().collect::<Vec<_>>();
    check(unsafe{BCryptOpenAlgorithmProvider(&mut alg.0,sha.as_ptr(),std::ptr::null(),0)})?;
    let mut h=Hash(null_mut());
    // Modern Windows allocates the hash object when object/length are null/zero.
    check(unsafe{BCryptCreateHash(alg.0,&mut h.0,null_mut(),0,std::ptr::null(),0,0)})?;
    let mut input=file.try_clone()?;
    input.rewind()?;
    let mut buf=[0u8;64*1024];
    loop{
        let n=input.read(&mut buf)?;
        if n==0{break}
        check(unsafe{BCryptHashData(h.0,buf.as_ptr(),n as u32,0)})?;
    }
    let mut out=[0;32];
    check(unsafe{BCryptFinishHash(h.0,out.as_mut_ptr(),out.len() as u32,0)})?;
    Ok(out.into_iter().map(|x|format!("{x:02x}")).collect())
}

pub(crate) struct PinnedInstalledPackage {
    entries:Vec<PinnedBundleFile>,
    #[cfg(feature="workspace-native-fresh")]
    profile:Option<crate::workspace_gate::native_location::fresh_genesis::PinnedNativeProfile>,
    #[cfg(feature="workspace-native-fresh")]
    closure:Option<crate::workspace_gate::native_location::p5_closure::PinnedP5Closure>,
}
impl PinnedInstalledPackage {
    pub(crate) fn revalidate(&self)->io::Result<()>{
        #[cfg(feature="workspace-native-fresh")]
        if let Some(profile)=&self.profile{profile.revalidate().map_err(|_|refused())?}
        #[cfg(feature="workspace-native-fresh")]
        if let Some(full)=&self.closure{full.revalidate().map_err(|_|refused())?}
        self.entries.iter().try_for_each(|f|f.revalidate().map_err(|_|refused()))
    }
}
/// Release shell generates this UUID for its own readiness correlation. It is
/// output correlation only, not a writer-exclusion or package trust proof.
pub(crate) struct ShellLaunchId(String);
impl ShellLaunchId {
    pub(crate) fn parse(text:String)->io::Result<Self>{
        if text.len()!=36 || !text.bytes().enumerate().all(|(i,b)|{
            if matches!(i,8|13|18|23){b==b'-'}
            else{b.is_ascii_digit()||(b'a'..=b'f').contains(&b)}
        }){return Err(refused())}
        Ok(Self(text))
    }
}
pub(crate) struct InstalledWriterCommand { command:Command, package:PinnedInstalledPackage }
impl InstalledWriterCommand {
    pub(crate) fn into_retained_parts(self)->(Command,PinnedInstalledPackage){ (self.command,self.package) }

    #[cfg(feature="workspace-native-fresh")]
    pub(crate) fn gui_from_shell(data:&Path,port:u16,launch_id:ShellLaunchId)->io::Result<Self>{
        use crate::workspace_gate::native_location::fresh_genesis::open_active;
        use crate::workspace_gate::{native_location::p5_closure::{installed_sidecar_path,PinnedP5Closure},GateError};
        let expected=installed_sidecar_path().map_err(|_|refused())?;
        let exe=std::env::current_exe()?;
        if !crate::workspace_gate::same_spelling(&expected,&exe){return Err(refused())}
        let path=expected.parent().ok_or_else(refused)?.join("p5");
        let closure=PinnedP5Closure::open(&path,|f|digest(f).map_err(|_|GateError::UnsafeGate))
            .map_err(|_|refused())?;
        let active=open_active().map_err(|_|refused())?;
        if !active.matches_workspace(data).map_err(|_|refused())?{return Err(refused())}
        let profile=active.into_profiles();
        let mut spec=Self::gui(data,port,launch_id)?;
        // Independent KnownFolder-owned candidate, not derived from an inherited
        // HOME or from string relations between untrusted environment fields.
        profile.apply(&mut spec.command);
        spec.package.profile=Some(profile);
        spec.package.closure=Some(closure);
        spec.package.revalidate()?;
        Ok(spec)
    }

    // Audited release layout: installed launcher sibling of p5 resources.
    // Known build-time exact image/code hashes are required. No digest from
    // inherited environment or a same-user text file authorizes this route.
    // No current build injects these; inert/ordinary route stays unchanged.
    pub(crate) fn gui(data:&Path,port:u16,launch_id:ShellLaunchId)->io::Result<Self>{
        if !data.is_absolute() || port==0{return Err(refused())}
        let exe=std::env::current_exe()?;
        let install=exe.parent().ok_or_else(refused)?;
        let resources=install.join("p5");
        let node=resources.join("node/node.exe");
        let server=resources.join("backend/server.mjs");
        let mcp=resources.join("backend/mcp-stdio.mjs");
        let web_index=resources.join("web/index.html");
        let mut entries=Vec::new();
        for (path,build_pin) in [(&node,option_env!("TESS_BUILD_NODE_SHA256")),
              (&server,option_env!("TESS_BUILD_SERVER_SHA256")),
              (&mcp,option_env!("TESS_BUILD_MCP_SHA256")),
              (&web_index,option_env!("TESS_BUILD_WEB_INDEX_SHA256"))] {
            let expected=build_pin.ok_or_else(refused)?;
            if expected.len()!=64 || !expected.bytes().all(|b|b.is_ascii_digit()||(b'a'..=b'f').contains(&b)){return Err(refused())}
            let canonical_separator=path.components().collect::<PathBuf>();
            let f=PinnedBundleFile::open(&canonical_separator).map_err(|_|refused())?;
            if digest(f.handle())?!=expected{return Err(refused())}
            entries.push(f);
        }
        let mut command=Command::new(node);
        command.env_clear().creation_flags(0x08000000).current_dir(install);
        // Do not take Node flags, preload paths, or shell hooks from the caller.
        for key in ["SystemRoot","WINDIR","TEMP","TMP","LANG","LC_ALL","TZ"]{
            if let Some(value)=std::env::var_os(key){command.env(key,value);}
        }
        command.arg(server).arg("--data").arg(data).arg("--desktop").arg("--port").arg(port.to_string())
            .env("TESSERACT_SUPERVISED","1").env("TESSERACT_LAUNCH_ID",launch_id.0).env("TESSERACT_DRIVE_DPAPI_EXE",&exe)
            .env("TESSERACT_MCP_ENTRY",&mcp).env("TESSERACT_WEB_DIR",resources.join("web"));
        let package=PinnedInstalledPackage{entries,
            #[cfg(feature="workspace-native-fresh")]
            profile:None,
            #[cfg(feature="workspace-native-fresh")]
            closure:None};
        package.revalidate()?;
        Ok(Self{command,package})
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn launch_ready_id_is_exact_and_only_for_correlation(){
        assert!(ShellLaunchId::parse("6f1c175f-a9a6-4ab3-98d6-97bce15d2272".into()).is_ok());
        for bad in ["","some-client"," 6f1c175f-a9a6-4ab3-98d6-97bce15d2272",
            "6F1C175F-a9a6-4ab3-98d6-97bce15d2272","6f1c175f-a9a6-4ab3-98d6-97bce15d2272
"] {
            assert!(ShellLaunchId::parse(bad.into()).is_err());
        }
    }
}
