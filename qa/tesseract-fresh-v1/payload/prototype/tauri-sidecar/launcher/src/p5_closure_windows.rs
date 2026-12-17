// Exact p5 resource closure for the opted-in Windows package only.
use super::*;
use std::{collections::BTreeMap,fs::read_dir,io::{Read,Seek}};

const MANIFEST:&str="tesseract-p5-manifest.v1";
const HEADER:&str="TESSERACT-P5-MANIFEST/1\n";
const LIMIT:usize=512;
const MAX_BYTES:u64=448*1024;

#[derive(Clone,Debug,PartialEq,Eq)]
enum Entry{Directory,File(String)}
fn supported(rel:&str)->bool{
    !rel.is_empty()&&rel.len()<=768&&rel.split('/').all(|part|{
        !part.is_empty()&&part.len()<=180&&!part.ends_with('.')&&!reserved_name(part)
            &&part.bytes().all(|x|x.is_ascii_alphanumeric()||matches!(x,b'_'|b'-'|b'.'))
    })&& !rel.eq_ignore_ascii_case(MANIFEST)
}
fn is_digest(s:&str)->bool{
    s.len()==64&&s.bytes().all(|x|x.is_ascii_digit()||(b'a'..=b'f').contains(&x))
}
fn expected_records(s:&str)->Result<BTreeMap<String,Entry>,GateError>{
    let data=s.strip_prefix(HEADER).ok_or_else(refuse)?;
    if !data.ends_with('\n'){return Err(refuse())}
    let mut entries=BTreeMap::new();
    let mut last=String::new();
    for row in data.strip_suffix('\n').ok_or_else(refuse)?.split('\n'){
        if entries.len()==LIMIT{return Err(refuse())}
        let fields=row.split('\t').collect::<Vec<_>>();
        let (rel,entry)=match fields.as_slice(){
            ["D",rel]=>(*rel,Entry::Directory),
            ["F",sha,rel] if is_digest(sha)=>(*rel,Entry::File((*sha).to_owned())),
            _=>return Err(refuse()),
        };
        if !supported(rel){return Err(refuse())}
        let folded=rel.to_ascii_lowercase();
        if folded<=last{return Err(refuse())}
        if let Some((parent,_))=rel.rsplit_once('/') {
            if entries.get(parent)!=Some(&Entry::Directory){return Err(refuse())}
        }
        last=folded;
        entries.insert(rel.to_owned(),entry);
    }
    for required in ["node/node.exe","backend/server.mjs","backend/mcp-stdio.mjs","web/index.html"]{
        if !matches!(entries.get(required),Some(Entry::File(_))){return Err(refuse())}
    }
    Ok(entries)
}
fn bound_walk(root:&Path,rel:&str,expected:&mut BTreeMap<String,Entry>)->Result<(),GateError>{
    for entry in read_dir(root.join(rel)).map_err(|_|refuse())? {
        let entry=entry.map_err(|_|refuse())?;
        let name=entry.file_name();
        let name=name.to_str().ok_or_else(refuse)?;
        if rel.is_empty()&&name==MANIFEST {continue}
        let path=if rel.is_empty(){name.to_owned()}else{format!("{rel}/{name}")};
        if !supported(&path){return Err(refuse())}
        let checked=expected.remove(&path).ok_or_else(refuse)?;
        let kind=entry.file_type().map_err(|_|refuse())?;
        match checked {
            Entry::Directory if kind.is_dir()&&!kind.is_symlink()=>bound_walk(root,&path,expected)?,
            Entry::File(_) if kind.is_file()&&!kind.is_symlink()=>{},
            _=>return Err(refuse()),
        }
    }
    Ok(())
}
pub(crate) struct PinnedP5Closure {
    root:PinnedLocalDir,
    manifest:PinnedBundleFile,
    expected:BTreeMap<String,Entry>,
    files:Vec<PinnedBundleFile>,
    dirs:Vec<PinnedLocalDir>,
}
impl PinnedP5Closure {
    pub(crate) fn open(root:&Path,digest:impl Fn(&File)->Result<String,GateError>)->Result<Self,GateError>{
        let expected_digest=option_env!("TESS_BUILD_P5_MANIFEST_SHA256").ok_or_else(refuse)?;
        if !is_digest(expected_digest){return Err(refuse())}
        let root=pin_local_dir(root)?;
        let manifest=PinnedBundleFile::open(&root.path.join(MANIFEST))?;
        if file_info(manifest.handle())?.bytes()>MAX_BYTES||digest(manifest.handle())?!=expected_digest{
            return Err(refuse())
        }
        let mut stream=manifest.handle().try_clone().map_err(|_|refuse())?;
        stream.rewind().map_err(|_|refuse())?;
        let mut text=String::new();
        stream.take(MAX_BYTES+1).read_to_string(&mut text).map_err(|_|refuse())?;
        if text.len() as u64>MAX_BYTES{return Err(refuse())}
        let expected=expected_records(&text)?;
        let mut files=Vec::new();
        let mut dirs=Vec::new();
        for (rel,item) in &expected{
            let path=rel.split('/').fold(root.path.clone(),|path,comp|path.join(comp));
            match item{
                Entry::Directory=>dirs.push(pin_local_dir(&path)?),
                Entry::File(sha)=>{
                    let pin=PinnedBundleFile::open(&path)?;
                    if digest(pin.handle())?!=*sha{return Err(refuse())}
                    files.push(pin);
                }
            }
        }
        let state=Self{root,manifest,expected,files,dirs};
        state.revalidate()?;
        Ok(state)
    }
    pub(crate) fn revalidate(&self)->Result<(),GateError>{
        let root=pin_local_dir(&self.root.path)?;
        if root.physical_chain!=self.root.physical_chain{return Err(refuse())}
        self.manifest.revalidate()?;
        for directory in &self.dirs{
            if pin_local_dir(&directory.path)?.physical_chain!=directory.physical_chain{return Err(refuse())}
        }
        for pin in &self.files{pin.revalidate()?}
        let mut remaining=self.expected.clone();
        bound_walk(&root.path,"",&mut remaining)?;
        if !remaining.is_empty(){return Err(refuse())}
        Ok(())
    }
}
/// No direct user-supplied argv/environment can select installed native code.
#[cfg(feature="workspace-native-fresh")]
pub(crate) fn installed_p5_for_current_sidecar()->Result<PathBuf,GateError>{
    let local=known(&LOCAL_APP_DATA)?;
    let expected=local.join("Tesseract Desktop Candidate").join("tesseract-sidecar.exe");
    let actual=std::env::current_exe().map_err(|_|refuse())?;
    if !same_spelling(&expected,&actual){return Err(refuse())}
    Ok(expected.parent().ok_or_else(refuse)?.join("p5"))
}
#[cfg(test)]
mod tests{
    use super::*;
    const VALID:&str=concat!("TESSERACT-P5-MANIFEST/1\n",
        "D\tbackend\n",
        "F\t0000000000000000000000000000000000000000000000000000000000000000\tbackend/mcp-stdio.mjs\n",
        "F\t1111111111111111111111111111111111111111111111111111111111111111\tbackend/server.mjs\n",
        "D\tnode\n",
        "F\t2222222222222222222222222222222222222222222222222222222222222222\tnode/node.exe\n",
        "D\tweb\n",
        "F\t3333333333333333333333333333333333333333333333333333333333333333\tweb/index.html\n");
    #[test]
    fn exactly_ordered_checked_manifest_paths_and_required_files(){
        assert_eq!(expected_records(VALID).unwrap().len(),7);
        for changed in [
            VALID.replace("node/node.exe","node\\node.exe"),
            VALID.replace("web/index.html","web/../index.html"),
            VALID.replace("D\tweb\n",""),
            VALID.replace("D\tweb\n","D\tweb\nD\tWeb\n"),
            VALID.replace("D\tweb\n","D\tweb\nD\tweb/AUX\n"),
            VALID.trim_end().to_owned(),
        ] {assert!(expected_records(&changed).is_err());}
    }
}
