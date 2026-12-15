// Additional deterministic families outside the original catalog. Deliberately
// place the lookup targets behind near-neighbours and the first visible page.
export const corpus = [], targets = [], uncertain = [], absent = [];
const families = ["amber","bamboo","cobalt","drift","ember","frost","grove","harbor",
  "iris","jasper","kelp","lime","mango","north","orbit","poppy","quartz","river","spruce","tide"];
for (const [i,family] of families.entries()) {
  const version = (i + 1) + ".1";
  const root = family + "-" + version;
  const id = "lab/" + root;
  const label = "离线样本" + String(i+1).padStart(2,"0");
  // Similar names are separate identities. A spelling variant can suggest
  // several valid IDs, but must never select one by price, tier or length.
  for (const suffix of ["0","1","2","-20260501","-20260601","-mini","-mini:free","-mini:batch",
    "-small","-large","-pro","-pro:free","-long","-thinking","-vision","-preview","-code",
    "-code-latest","-voice","-test",":free",":batch",""]) {
    corpus.push({id:id+suffix, name:label+suffix});
  }
  for (const path of ["org/alpha/","org/beta/"]) corpus.push({id:path+root+"-turbo",name:label+" 加速"});
  targets.push(["exact",id,id],["exact",id+"-code",id+"-code"],
    ["shape",family.toUpperCase()+" "+version+" MINI:FREE",id+"-mini:free"],
    ["shape","lab/"+family+"_"+version.replace(".","p")+"_20260601",id+"-20260601"],
    ["label",label,id]);
  uncertain.push([root+" turbo",["org/alpha/"+root+"-turbo","org/beta/"+root+"-turbo"]]);
  absent.push(id+"-20260701", "unlisted/"+root+"-mini:free", id+"-mini:latest");
}
